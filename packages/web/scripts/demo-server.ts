// A local server with sample data, for looking at the UI without setting anything up:
//   pnpm build && pnpm --filter @kg/web demo        then open http://127.0.0.1:8790/
// Everything lives in memory and is gone when it stops. KG_ADMIN_TOKEN, if set, turns on sign-in.
// The sample is the evaluation's synthetic shop estate, read through the real pipeline.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Admin } from "@kg/admin";
import { SecretBox } from "@kg/config";
import { newId, type Job } from "@kg/core";
import { buildEstate, loadCorpus, seedDecisionChains } from "@kg/eval";
import { codeSymbol } from "@kg/linking";
import { loadPacks } from "@kg/connectors";
import { createHttpApi } from "@kg/http-api";
import { HashingEmbedder, HeuristicDecisionModel, LexicalReranker, NativeConverter } from "@kg/inference";
import { Channel, Ledger, mineConventions, reviewConvention } from "@kg/ledger";
import { JobRunner, SyncService } from "@kg/pipeline";
import { Ranker } from "@kg/ranking";
import { MemoryStore } from "@kg/store";
import { seedDemoConventions } from "./demo-conventions.js";
import { seedDemoMedia } from "./demo-media.js";
import { DemoTranscriber, seedDemoChannel } from "./demo-channel.js";
import { MemoryWeights, demoDrift, seedQueryLog, seedVerification } from "./demo-verify.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8790);
const token = process.env.KG_ADMIN_TOKEN;

const store = new MemoryStore();
await store.init();
const admin = new Admin(store, new SecretBox(SecretBox.generateKey()), { enforcePermissions: false });
const embedder = new HashingEmbedder(64);
const decisions = new HeuristicDecisionModel();
const weights = new MemoryWeights();
const dataDir = await mkdtemp(join(tmpdir(), "kg-demo-"));
const packs = await loadPacks(join(here, "../../../packs"));
const pilotId = "src_11111111111111111111111111111111";
let revision = 1;
const pilot = new SyncService({
  store, embedder, packs, converters: [new NativeConverter()], mirrorsDir: dataDir,
  codeGraphFor: async () => undefined,
  secrets: { revealSecret: async () => "", updateSecret: async () => {} },
  fetch: async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://pilot.example.test") throw new Error("Unknown demo source");
    if (url.pathname === "/rest/api/content/42/child/comment") return Response.json({ results: [] });
    if (url.pathname !== "/rest/api/content/42") return new Response(null, { status: 404 });
    return Response.json({ id: "42", type: "page", title: "Warehouse reservation policy", space: { key: "OPS" },
      version: { number: revision, when: new Date(Date.now() - (revision === 1 ? 86_400_000 : 60_000)).toISOString() },
      restrictions: { read: { restrictions: { user: { results: [] }, group: { results: [] } } } },
      body: { storage: { value: `<h2>Pickup window</h2><p>The warehouse reservation expires after ${revision === 1 ? 15 : 30} minutes. Unclaimed inventory returns to the available stock pool.</p>` } },
    });
  },
});
const reranker = new LexicalReranker();
const ranker = new Ranker({ store, embedder, reranker, decisions, weightsFor: (p) => weights.weights(p),
  readPage: async (projectId, input, signal) => {
    if (input.sourceIds?.[0] !== pilotId || input.pageId !== "42") return;
    const result = await pilot.readPilot(projectId, pilotId, "42", signal, input.mode !== "live");
    if (!result) return;
    const reader = new Ranker({ store: result.store, embedder, reranker, decisions, directReadSignal: signal });
    const pack = await reader.ask(projectId, { ...input, mode: "local_only" });
    return { ...pack, coverage: { partialFields: result.partialFields, attempts: result.attempts } };
  },
});

// The shop estate, in a project of the "Acme" organization.
const { estate, golden } = await loadCorpus(join(here, "../../../eval/corpora/synthetic"));
// With a few of the evaluation's decision chains: one fact about one class that changed two to four
// times across pages and commits, so the decisions page has versions to show.
const chains = seedDecisionChains(8, []);
const chainDocs = chains.estate.documents.filter((d) => d.source === "wiki" || d.source === "git");
estate.documents.push(...chainDocs);
estate.symbols.push(...chains.estate.symbols.filter((s) => chainDocs.some((d) => d.title.startsWith(s.name))));
// Pages that match the code and newer ones that describe it as it was, for the verification page.
const drift = demoDrift();
estate.documents.push(...drift.documents);
const docToArtifact = await buildEstate(store, embedder, estate, "prj_shop");
await store.upsertOrganization({ id: "eval-org", name: "Acme", createdAt: new Date().toISOString() });
await store.upsertProject({ id: "prj_shop", organizationId: "eval-org", name: "Shop", description: "Orders, payments and inventory: the wiki, Jira, the repository, its pull requests and meeting notes.", createdAt: new Date().toISOString() });
await admin.pairCodeGraph("prj_shop", "http://localhost:9090/mcp", "sample-code-graph-key", "shop");
const shopSymbols = (estate.symbols ?? []).map((s) => codeSymbol({ ...s, commit: "head" }));
const verifier = await seedVerification(store, "prj_shop", shopSymbols, drift, docToArtifact, decisions);
// A query log with helpful and unhelpful marks, so the ranking page has something to learn from.
await seedQueryLog(store, ranker, "prj_shop", golden, docToArtifact);

// What syncs look like: recent syncs, one source failing, jobs in every state.
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const sources = await store.listSources("prj_shop");
for (const [i, s] of sources.entries()) {
  await store.upsertSource({
    ...s,
    lastSyncAt: ago(4 + i * 37),
    ...(s.kind === "confluence" ? { root: { ...s.root, scopeMode: "space" }, lastInventoryAt: ago(64),
      lastRun: { documents: 12, unchanged: 9, requests: 15, partialFields: ["images"], completedAt: ago(4 + i * 37), scopeGeneration: 1 } } : {}),
    ...(s.kind === "jira" ? { route: "mcp-oauth" as const, root: { ...s.root, mcpUrl: "https://mcp.atlassian.com/v1/mcp" }, partialFields: ["changelog"], lastError: "Jira MCP sign-in expired; sign in again to resume syncing" } : {}),
    ...(s.kind === "confluence" || s.kind === "github" ? { route: "rest-token" as const } : {}),
  });
}
const job = (kind: Job["kind"], state: Job["state"], min: number, extra: Partial<Job> = {}): Job => ({
  id: newId("job"), projectId: "prj_shop", kind, priority: 50, heavy: kind === "media", state, attempts: state === "queued" ? 0 : 1,
  payload: { sourceId: sources[0]?.id }, createdAt: ago(min + 1), ...(state !== "queued" ? { startedAt: ago(min) } : {}),
  ...(state === "done" || state === "failed" ? { finishedAt: ago(Math.max(0, min - 1)) } : {}), ...extra,
});
for (const j of [
  job("sync-source", "done", 180), job("embed", "done", 178), job("verify", "done", 120), job("sync-source", "done", 64),
  job("media", "failed", 40, { attempts: 3, error: "whisper: audio stream could not be decoded (standup-2026-12-09.m4a); ffmpeg exited with code 1: Invalid data found when processing input. The file may be cut short or use a codec this machine cannot read\nat readMedia (media-worker.ts:88)", payload: { sourceId: sources[4]?.id, doc: { title: "Standup recording, Dec 9" } } }),
  job("sync-source", "failed", 12, { error: "Jira MCP sign-in expired", payload: { sourceId: sources[1]?.id } }),
  job("embed", "running", 2, { heartbeatAt: ago(0) }),
  job("media", "queued", 1, { payload: { sourceId: sources[4]?.id, doc: { title: "Architecture review recording" } } }),
]) await store.enqueueJob(j);

// A second organization and project, so the switchers have somewhere to go.
const other = await admin.createOrganization("Northwind");
const billing = await admin.createProject(other.id, "Billing platform", "Invoices and the ledger service.");
await admin.createProject(other.id, "Data pipeline");
await admin.createProject("eval-org", "Mobile app", "iOS and Android clients.");
const key = await admin.createApiKey("prj_shop", "demo-reader", ["read"]);

await store.upsertSource({ id: pilotId, projectId: "prj_shop", name: "Warehouse pilot (simulated)", kind: "confluence", route: "rest-token",
  schedule: "manual", createdAt: ago(90), credentialId: "demo-only", scopeGeneration: 1,
  root: { baseUrl: "https://pilot.example.test", siteId: "warehouse-demo", scopeMode: "single", pageId: "42", liveRead: "true" } });
await pilot.syncSource(pilotId);
revision = 2;
ranker.invalidate("prj_shop");
const runner = new JobRunner(store);
runner.on("sync-source", async (j, signal) => {
  if (j.payload["sourceId"] === pilotId) {
    await pilot.syncSource(pilotId, { signal });
    ranker.invalidate(j.projectId);
    return;
  }
  await new Promise((r) => setTimeout(r, 6_000));
  const s = await store.getSource(String(j.payload["sourceId"]));
  if (!s) return;
  const { lastError: _e, ...rest } = s;
  if (s.route === "mcp-oauth" && !s.credentialId) {
    await store.upsertSource({ ...s, lastError: "not signed in to the MCP server; sign in and sync again" });
    throw new Error("not signed in to the MCP server; sign in and sync again");
  }
  await store.upsertSource({ ...rest, lastSyncAt: new Date().toISOString() });
});
runner.startPolling();

// A recording and a picture in the meeting notes, so their citations can be played and shown.
const notes = sources.find((s) => s.kind === "folder");
if (notes) await seedDemoMedia(store, embedder, dataDir, notes);
// Decisions recorded by people and confirmed in the channel, one replacing another.
const ledger = new Ledger(store, embedder, { hints: packs.decisionHints() });
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const retries = await ledger.record("prj_shop", { statement: "The outbox relay retries a failed send three times, one minute apart.", rationale: "Most broker errors clear within a minute.", scope: ["OutboxRelay", "notifications"], decidedAt: daysAgo(95), deciders: ["Priya", "Raj"], author: "priya", origin: "human" });
await ledger.record("prj_shop", { statement: "The outbox relay backs off for up to an hour instead of retrying three times.", rationale: "Retries during the broker outage on Dec 2 flooded the payments queue.", scope: ["OutboxRelay", "notifications"], decidedAt: daysAgo(9), deciders: ["Priya"], alternatives: ["Keep three retries and add a dead-letter queue", "Drop failed sends after one retry"], supersedes: [retries.decision.id], author: "priya", origin: "human" });
await ledger.record("prj_shop", { statement: "Refunds over 500 euros need a second approver from finance.", rationale: "Audit finding from the Q3 review.", scope: ["RefundService", "payments"], decidedAt: daysAgo(40), deciders: ["Meera"], author: "meera", origin: "human" });
await ledger.record("prj_shop", { statement: "Stock is held for 15 minutes while a cart checks out.", scope: ["InventoryService"], decidedAt: daysAgo(62), deciders: ["Ankit", "Raj"], author: "ankit", origin: "human" });
await ledger.record("prj_shop", { statement: "Session signing keys rotate every 30 days.", scope: ["identity", "IDN-3"], decidedAt: daysAgo(20), deciders: ["Sara"], status: "proposed", author: "sara", origin: "human" });
// Commit history and review threads in two repositories, mined into conventions; one review rule
// is already confirmed in better words, the rest wait for a person.
await seedDemoConventions(store, embedder, "prj_shop");
const mine = (p: string) => mineConventions(store, p, embedder);
await mine("prj_shop");
const logRule = (await store.listConventions("prj_shop", "shop")).find((c) => c.kind === "review" && /order id/.test(c.rule));
if (logRule) await reviewConvention(store, "prj_shop", logRule.id, "confirm", "priya", "Log the order id with every checkout and payment error.");
// The interview channel: a short conversation, and a stand-in for the speech model.
const channelDeps = { store, ledger, embedder, transcriber: new DemoTranscriber(), converters: [new NativeConverter()], workDir: join(dataDir, "channel-work"), dataDir };
await seedDemoChannel(channelDeps, join(dataDir, "uploads"), "prj_shop");
const channel = new Channel(channelDeps);
const server = createHttpApi({
  store, ranker, admin, jobs: runner, ledger, channel, verifier, weights, mineConventions: mine,
  uploadsDir: join(dataDir, "uploads"), dataDir, version: "0.1.0-demo",
  operator: { ...(token ? { token } : {}), open: !token, central: false },
  ui: { dir: join(here, "..", "dist") },
  snapshots: { embedding: { model: embedder.model, dimensions: embedder.dimensions }, blobRoot: dataDir, workDir: join(dataDir, "snapshot-work") },
  // No real code graph runs beside the demo: the test answers as one with the shop's repositories would.
  // No GitHub behind the demo: any token "reaches" the shop's repositories, so the pickers can be tried.
  githubFetch: async (input) => {
    const u = new URL(String(input));
    const at = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    const repo = (owner: string, name: string, days: number, priv = true) => ({ name, full_name: `${owner}/${name}`, owner: { login: owner }, private: priv, archived: false, default_branch: "main", clone_url: `https://github.com/${owner}/${name}.git`, pushed_at: at(days) });
    const ok = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
    if (u.pathname === "/user/repos") return ok([repo("acme", "shop-api", 0.2), repo("acme", "shop-web", 1), repo("acme", "payments", 3), repo("acme", "infra", 9), repo("acme", "design-system", 20, false), repo("ravi-k", "dotfiles", 40, false)]);
    if (/^\/repos\/[^/]+\/[^/]+$/.test(u.pathname)) return ok({ default_branch: "main" });
    if (u.pathname.endsWith("/branches")) return ok([{ name: "main", protected: true }, { name: "release/2026-12", protected: true }, { name: "feature/outbox-relay", protected: false }, { name: "fix/refund-approver", protected: false }]);
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  },
  testCodeGraph: async () => ({ repositories: 2, sample: ["shop-api", "shop-web"] }),
  // No Atlassian behind the demo either: the "sign-in page" is the server's own callback, which
  // finishes at once with the tool list a Rovo server shows.
  signInFlows: {
    start: async (o) => ({ authorizationUrl: `${o.redirectUrl}?state=${encodeURIComponent(o.state)}&code=demo-code` }),
    finish: async (o) => {
      await o.persist(JSON.stringify({ demo: true }));
      return ["getAccessibleAtlassianResources", "searchJiraIssuesUsingJql", "getJiraIssue", "searchConfluenceUsingCql", "getConfluencePage", "getConfluencePageFooterComments"];
    },
  },
});
await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
console.log(`Demo on http://127.0.0.1:${port}/ (${token ? "operator token required" : "open: this machine is the operator"})`);
console.log(`Read-only project key for "Shop": ${key.key}`);
console.log(`Other projects: ${billing.name} (${billing.id}) and more.`);
