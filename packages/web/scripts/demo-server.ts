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
import { buildEstate, loadCorpus } from "@kg/eval";
import { createHttpApi } from "@kg/http-api";
import { HashingEmbedder, HeuristicDecisionModel, LexicalReranker } from "@kg/inference";
import { Ledger, Verifier } from "@kg/ledger";
import { JobRunner } from "@kg/pipeline";
import { Ranker } from "@kg/ranking";
import { MemoryStore } from "@kg/store";
import { seedDemoMedia } from "./demo-media.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8790);
const token = process.env.KG_ADMIN_TOKEN;

const store = new MemoryStore();
await store.init();
const admin = new Admin(store, new SecretBox(SecretBox.generateKey()), { enforcePermissions: false });
const embedder = new HashingEmbedder(64);
const ranker = new Ranker({ store, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel() });

// The shop estate, in a project of the "Acme" organization.
const { estate } = await loadCorpus(join(here, "../../../eval/corpora/synthetic"));
await buildEstate(store, embedder, estate, "prj_shop");
await store.upsertOrganization({ id: "eval-org", name: "Acme", createdAt: new Date().toISOString() });
await store.upsertProject({ id: "prj_shop", organizationId: "eval-org", name: "Shop", description: "Orders, payments and inventory: the wiki, Jira, the repository, its pull requests and meeting notes.", createdAt: new Date().toISOString() });
await admin.pairCodeGraph("prj_shop", "http://localhost:9090/mcp", "sample-code-graph-key", "shop");

// What syncs look like: recent syncs, one source failing, jobs in every state.
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const sources = await store.listSources("prj_shop");
for (const [i, s] of sources.entries()) {
  await store.upsertSource({
    ...s,
    lastSyncAt: ago(4 + i * 37),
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

// No connectors run in the demo either: a sync takes a few seconds and marks its source synced, so a
// sync can be started from the UI and followed to its end. An MCP source nobody signed in to fails.
const runner = new JobRunner(store);
runner.on("sync-source", async (j) => {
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

const dataDir = await mkdtemp(join(tmpdir(), "kg-demo-"));
// A recording and a picture in the meeting notes, so their citations can be played and shown.
const notes = sources.find((s) => s.kind === "folder");
if (notes) await seedDemoMedia(store, embedder, dataDir, notes);
const server = createHttpApi({
  store, ranker, admin, jobs: runner, ledger: new Ledger(store, embedder), verifier: new Verifier({ store }),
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
