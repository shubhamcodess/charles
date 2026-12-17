import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SecretBox } from "@kg/config";
import { Admin } from "@kg/admin";
import { HashingEmbedder, HeuristicDecisionModel, LexicalReranker, NativeConverter } from "@kg/inference";
import { Channel, Ledger, Verifier } from "@kg/ledger";
import { MemoryStore } from "@kg/store";
import { packsFrom } from "@kg/connectors";
import { JobRunner, SyncService } from "@kg/pipeline";
import { Ranker } from "@kg/ranking";
import { StaticCodeGraph, codeSymbol, syncCodeRefs } from "@kg/linking";
import { createHttpApi } from "../src/index.js";

let server: Server;
let base: string;
let adminKey: string;
let readKey: string;
let writeKey: string;
let otherKey: string;
let runner: JobRunner;
let docs: string;
let kgStore: MemoryStore;
let shopId: string;
const OPERATOR = "operator-token-for-tests-0123456789";

const call = async (method: string, path: string, key: string | undefined, body?: unknown, raw?: Buffer) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(raw ? { "content-type": "application/octet-stream" } : body ? { "content-type": "application/json" } : {}) },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};

beforeAll(async () => {
  const store = new MemoryStore();
  await store.init();
  const admin = new Admin(store, new SecretBox(SecretBox.generateKey()));
  const org = await admin.createOrganization("Org");
  const p = await admin.createProject(org.id, "Shop");
  kgStore = store;
  shopId = p.id;
  const other = await admin.createProject(org.id, "Other");
  adminKey = (await admin.createApiKey(p.id, "owner", ["admin"])).key;
  readKey = (await admin.createApiKey(p.id, "agent", ["read"])).key;
  writeKey = (await admin.createApiKey(p.id, "writer", ["write"])).key;
  otherKey = (await admin.createApiKey(other.id, "agent", ["admin"])).key;
  const embedder = new HashingEmbedder(64);
  const sync = new SyncService({ store, embedder, packs: packsFrom([]), converters: [new NativeConverter()], mirrorsDir: await mkdtemp(join(tmpdir(), "kg-m-")), secrets: admin });
  runner = new JobRunner(store).on("sync-source", (job, signal) => sync.syncSource(job.payload["sourceId"] as string, { signal, full: !!job.payload["full"] }).then(() => undefined));
  const ranker = new Ranker({ store, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel() });
  const ledger = new Ledger(store, embedder);
  const channel = new Channel({ store, ledger, embedder, converters: [new NativeConverter()], workDir: await mkdtemp(join(tmpdir(), "kg-ch-")) });
  server = createHttpApi({ store, ranker, admin, jobs: runner, ledger, channel, verifier: new Verifier({ store }), operator: { token: OPERATOR }, uploadsDir: await mkdtemp(join(tmpdir(), "kg-up-")) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  docs = await mkdtemp(join(tmpdir(), "kg-docs-"));
  await writeFile(join(docs, "runbook.md"), "# Refund runbook\n\nRefunds over 500 euros need a second approver in the payments console.\n");
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("HTTP API", () => {
  it("checks keys and scopes", async () => {
    expect((await call("GET", "/healthz", undefined)).status).toBe(200);
    expect((await call("GET", "/api/v1/overview", undefined)).status).toBe(401);
    expect((await call("GET", "/api/v1/overview", "kgp_wrong")).status).toBe(401);
    expect((await call("POST", "/api/v1/sources", readKey, { kind: "folder", name: "x", root: { path: docs } })).status).toBe(401);
    expect((await call("GET", "/api/v1/nope", readKey)).status).toBe(404);
  });

  it("lets only the operator of a local server point a source at its disk (D-094)", async () => {
    const refused = await call("POST", "/api/v1/sources", adminKey, { kind: "folder", name: "x", route: "local", root: { path: docs } });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toContain("root.path");
    for (const url of ["/srv/repos/shop", "file:///srv/repos/shop", "ext::sh -c id", "--upload-pack=id", "-x@host:repo"]) {
      expect((await call("POST", "/api/v1/sources", adminKey, { kind: "git", name: "x", root: { url } })).status, url).toBe(403);
    }
    expect((await call("POST", "/api/v1/sources", adminKey, { kind: "jira", name: "x", route: "export-upload", root: { path: "/etc" } })).status).toBe(403);
    expect((await call("POST", "/api/v1/sources", adminKey, { kind: "folder", name: "x", root: { path: 1 } })).status).toBe(400);
    for (const url of ["https://github.com/acme/shop.git", "git@github.com:acme/shop.git", "ssh://git@host/acme/shop.git"]) {
      const ok = await call("POST", "/api/v1/sources", adminKey, { kind: "git", name: "remote", root: { url } });
      expect(ok.status, url).toBe(200);
      expect((await call("PUT", `/api/v1/sources/${ok.json.id}/route`, adminKey, { route: "local", root: { path: "/etc" } })).status).toBe(403);
      expect((await call("PATCH", `/api/v1/sources/${ok.json.id}`, adminKey, { root: { path: "/etc" } })).status).toBe(403);
      const edited = await call("PATCH", `/api/v1/sources/${ok.json.id}`, adminKey, { name: "renamed", root: { branch: "main" } });
      expect(edited.status).toBe(200);
      expect(edited.json).toMatchObject({ name: "renamed", root: { url, branch: "main" } });
      expect((await call("DELETE", `/api/v1/sources/${ok.json.id}`, adminKey)).status).toBe(200);
    }
  });

  it("adds a source, syncs it and answers questions", async () => {
    const added = await fetch(base + "/api/v1/sources", {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR}`, "x-kg-project": shopId, "content-type": "application/json" },
      body: JSON.stringify({ kind: "folder", name: "runbooks", route: "local", root: { path: docs } }),
    }).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, any> }));
    expect(added.status).toBe(200);
    expect(added.json.cursor).toBeUndefined();
    const sync = await call("POST", `/api/v1/sources/${added.json.id}/sync`, adminKey);
    expect(sync.json.queued).toBe(true);
    expect((await call("POST", `/api/v1/sources/${added.json.id}/sync`, adminKey)).json.queued).toBe(false);
    await runner.drain();
    const status = await call("GET", "/api/v1/status", readKey);
    expect(status.json.sources[0].lastSyncAt).toBeTruthy();
    const listed = await call("GET", "/api/v1/sources", readKey);
    expect(listed.json[0]).toMatchObject({ id: added.json.id, hasCredential: false, counts: { artifacts: 1, segments: expect.any(Number) } });
    expect(listed.json[0].counts.segments).toBeGreaterThan(0);
    const ask = await call("POST", "/api/v1/ask", readKey, { question: "Which approver do refunds over 500 euros need?" });
    expect(ask.json.status).toBe("ok");
    expect(ask.json.items[0].title).toBe("Refund runbook");
    const art = await call("GET", `/api/v1/artifacts/${ask.json.items[0].artifactId}`, readKey);
    expect(art.json.segments[0].text).toContain("second approver");
    expect(art.json.artifact.media).toBe(false);
    expect(art.json.segments[0]).toMatchObject({ modality: "text", media: false });
    expect(art.json.segments[0].validTo).toBeUndefined();
    // Only the documented filters reach the ranker, checked.
    expect((await call("POST", "/api/v1/search", readKey, { query: "refunds", kinds: ["Not a kind"] })).status).toBe(400);
    expect((await call("POST", "/api/v1/ask", readKey, { question: "refunds", asOf: "last week" })).status).toBe(400);
    expect((await call("POST", "/api/v1/ask", readKey, { question: "refunds", history: "yes" })).status).toBe(400);
    const scoped = await call("POST", "/api/v1/search", readKey, { query: "approver refunds", sourceIds: [added.json.id], limit: 5 });
    expect(scoped.json.items.length).toBeGreaterThan(0);
    expect((await call("POST", "/api/v1/search", readKey, { query: "approver refunds", sourceIds: ["src_none"] })).json.items).toHaveLength(0);
    // Another project's key sees none of it.
    expect((await call("GET", `/api/v1/artifacts/${ask.json.items[0].artifactId}`, otherKey)).status).toBe(404);
    expect((await call("POST", `/api/v1/sources/${added.json.id}/sync`, otherKey)).status).toBe(404);
    expect((await call("POST", "/api/v1/feedback", readKey, { queryId: ask.json.queryId, helpful: [] })).status).toBe(401);
    // Another project's key cannot mark this project's query.
    expect((await call("POST", "/api/v1/feedback", otherKey, { queryId: ask.json.queryId, helpful: [ask.json.items[0].segmentId] })).status).toBe(404);
    expect((await call("POST", "/api/v1/feedback", adminKey, { queryId: ask.json.queryId, helpful: [ask.json.items[0].segmentId] })).status).toBe(200);
  });

  it("runs verification and records verdicts", async () => {
    const ask = await call("POST", "/api/v1/ask", readKey, { question: "Which approver do refunds over 500 euros need?" });
    const seg = ask.json.items[0].segmentId as string;
    const checked = await call("POST", "/api/v1/verify", readKey, { id: seg });
    expect(checked.json).toMatchObject({ segmentId: seg, state: "unverifiable", claims: [] });
    expect((await call("POST", "/api/v1/verdicts", readKey, { id: seg, verdict: "supported" })).status).toBe(401);
    expect((await call("POST", "/api/v1/verdicts", writeKey, { id: seg, verdict: "maybe" })).status).toBe(400);
    expect((await call("POST", "/api/v1/verdicts", writeKey, { id: "seg_nope", verdict: "supported" })).status).toBe(404);
    const v = await call("POST", "/api/v1/verdicts", writeKey, { id: seg, verdict: "supported", by: "human", evidence: "checked with the payments team" });
    expect(v.json).toMatchObject({ targetId: seg, verdict: "supported", method: "human" });
    expect((await call("POST", "/api/v1/verify", readKey, { id: seg })).json.state).toBe("verified");
    expect((await call("POST", "/api/v1/verify", otherKey, { id: seg })).status).toBe(404);
    // The verification list: by state, with counts, the person's verdict and nothing for another project.
    const list = await call("GET", "/api/v1/verification?state=verified", readKey);
    expect(list.json.counts.verified).toBeGreaterThanOrEqual(1);
    expect(list.json.items.find((x: { segmentId: string }) => x.segmentId === seg)).toMatchObject({ state: "verified", verdict: { verdict: "supported", method: "human" }, claims: [] });
    expect((await call("GET", "/api/v1/verification", readKey)).json).toMatchObject({ state: "drifted", items: [], counts: { drifted: 0 } });
    expect((await call("GET", "/api/v1/verification?state=stale", readKey)).status).toBe(400);
    expect((await call("GET", "/api/v1/verification?state=verified", otherKey)).json.items).toEqual([]);
    // One passage by id, whatever state the list is set to, for the passage's own page.
    const one = await call("GET", `/api/v1/verification?segment=${seg}`, readKey);
    expect(one.json.items.map((x: { segmentId: string }) => x.segmentId)).toEqual([seg]);
    expect((await call("GET", `/api/v1/verification?segment=${seg}`, otherKey)).json.items).toEqual([]);
    // Its short id in a link finds it again; another project's key finds nothing.
    const short = seg.slice(4, 12);
    expect((await call("GET", `/api/v1/resolve?kind=segment&id=${short}`, readKey)).json).toEqual({ id: seg });
    expect((await call("GET", `/api/v1/resolve?kind=segment&id=${seg}`, readKey)).json).toEqual({ id: seg });
    expect((await call("GET", `/api/v1/resolve?kind=segment&id=${short}`, otherKey)).status).toBe(404);
  });

  it("shows everything known about a piece of code, and finds code by name (6k)", async () => {
    await syncCodeRefs(kgStore, shopId, new StaticCodeGraph([
      codeSymbol({ repo: "payments", kind: "class", fqn: "com.shop.RefundService", name: "RefundService", path: "src/RefundService.java", lineStart: 1, lineEnd: 60, commit: "c1" }),
      codeSymbol({ repo: "payments", kind: "method", fqn: "com.shop.RefundService", name: "approve", member: "approve", params: "Refund", path: "src/RefundService.java", lineStart: 12, lineEnd: 30, commit: "c1" }),
    ]));
    await writeFile(join(docs, "refunds.md"), "# Refund approvals\n\nRefundService.approve asks the payments console for a second approver when the amount is over 500 euros.\n");
    const src = (await call("GET", "/api/v1/sources", adminKey)).json[0];
    await call("POST", `/api/v1/sources/${src.id}/sync`, adminKey);
    await runner.drain();
    const key = "payments::method::com.shop.RefundService::approve(Refund)";
    const view = await call("GET", `/api/v1/code?key=${encodeURIComponent(key)}`, readKey);
    expect(view.status).toBe(200);
    expect(view.json.target).toEqual({ symbolKey: key, name: "RefundService.approve", kind: "method", repo: "payments", path: "src/RefundService.java", line: 12, exists: true });
    expect(view.json.related.map((r: { name: string }) => r.name)).toEqual(["RefundService"]);
    expect(view.json.status).toBe("ok");
    const item = view.json.items.find((i: { title: string }) => i.title === "Refund approvals");
    expect(item.code.map((c: { symbolKey: string }) => c.symbolKey)).toContain(key);
    expect(view.json.symbols).toBeUndefined();
    // The same by file, and nothing known is said plainly.
    expect((await call("GET", "/api/v1/code?repo=payments&path=src/RefundService.java", readKey)).json.target.name).toBe("RefundService");
    expect((await call("GET", "/api/v1/code?key=payments::class::com.shop.Nope", readKey)).json).toMatchObject({ status: "insufficient", related: [] });
    expect((await call("GET", "/api/v1/code", readKey)).status).toBe(400);
    expect((await call("GET", `/api/v1/code?key=${encodeURIComponent(key)}&history=maybe`, readKey)).status).toBe(400);
    expect((await call("POST", "/api/v1/context-for-code", readKey, { symbolKey: 7 })).status).toBe(400);
    // Another project's key knows nothing of this project's code or documents.
    expect((await call("GET", `/api/v1/code?key=${encodeURIComponent(key)}`, otherKey)).json.items).toEqual([]);
    // Finding code by name: the closest names first, filtered by repository and kind.
    const found = await call("GET", "/api/v1/code/symbols?q=refundservice", readKey);
    expect(found.json.items.map((r: { name: string }) => r.name)).toEqual(["RefundService", "RefundService.approve"]);
    expect(found.json.repos).toEqual(["payments"]);
    expect((await call("GET", "/api/v1/code/symbols?q=approve&kind=method", readKey)).json.total).toBe(1);
    expect((await call("GET", "/api/v1/code/symbols?kind=widget", readKey)).status).toBe(400);
    expect((await call("GET", "/api/v1/code/symbols?q=refund", otherKey)).json.items).toEqual([]);
  });

  it("takes an export upload and ingests it", async () => {
    const added = await call("POST", "/api/v1/sources", adminKey, { kind: "jira", name: "jira export", route: "export-upload", root: {} });
    const csv = 'Issue key,Summary,Description,Status,Created\nPAY-3,Refund approvals,"Refunds over 500 euros need a second approver",Done,2026-01-01\n';
    const up = await call("POST", `/api/v1/sources/${added.json.id}/upload?filename=jira.csv`, adminKey, undefined, Buffer.from(csv));
    expect(up.status).toBe(200);
    expect(up.json.jobId).toBeTruthy();
    await runner.drain();
    const search = await call("POST", "/api/v1/search", readKey, { query: "PAY-3", kinds: ["issue"] });
    expect(search.json.items[0].title).toContain("Refund approvals");
  });

  it("collects plain document uploads in one folder, so each adds to the last", async () => {
    const added = await call("POST", "/api/v1/sources", adminKey, { kind: "upload", name: "notes", route: "export-upload", root: {} });
    expect(added.status).toBe(200);
    for (const [name, text] of [["a.md", "# Ledger retries\n\nThe ledger client retries three times."], ["b.md", "# Payout cutoff\n\nPayouts close at 17:00 UTC."]]) {
      expect((await call("POST", `/api/v1/sources/${added.json.id}/upload?filename=${name}`, adminKey, undefined, Buffer.from(text!))).status).toBe(200);
      await runner.drain();
    }
    const src = (await call("GET", "/api/v1/sources", readKey)).json.find((x: { id: string }) => x.id === added.json.id);
    expect(src.lastError).toBeUndefined();
    expect(src.counts.artifacts).toBe(2);
  });

  it("records decisions, posts to the channel with uploaded files and answers questions", async () => {
    expect((await call("POST", "/api/v1/decisions", readKey, { statement: "x" })).status).toBe(401);
    const d1 = await call("POST", "/api/v1/decisions", writeKey, { statement: "We decided refunds over 500 euros need a second approver.", author: "Asha", scope: ["refunds"], decidedAt: "2026-01-10T00:00:00.000Z" });
    expect(d1.status).toBe(200);
    expect(d1.json.decision.author).toBe("Asha");
    const d2 = await call("POST", "/api/v1/decisions", writeKey, { statement: "From now on refunds over 500 euros need two approvers, no longer one.", scope: ["refunds"], decidedAt: "2026-03-01T00:00:00.000Z", supersedes: [d1.json.decision.id] });
    expect(d2.json.decision.author).toBe("writer");
    expect(d2.json.superseded).toEqual([d1.json.decision.id]);
    const list = await call("GET", "/api/v1/decisions?query=refund%20approvers", readKey);
    const recorded = list.json.entries.filter((e: { type: string }) => e.type === "recorded");
    expect(recorded.map((e: { id: string; status: string }) => [e.id, e.status])).toEqual([[d1.json.decision.id, "superseded"], [d2.json.decision.id, "accepted"]]);
    const then = await call("GET", "/api/v1/decisions?query=refund%20approvers&asOf=2026-02-01T00:00:00.000Z", readKey);
    expect(then.json.entries.filter((e: { type: string }) => e.type === "recorded").map((e: { id: string }) => e.id)).toEqual([d1.json.decision.id]);
    expect((await call("GET", "/api/v1/decisions", readKey)).status).toBe(400);

    const up = await call("POST", "/api/v1/channel/files?filename=notes.md", writeKey, undefined, Buffer.from("# Approver notes\n\nThe second approver must be from finance.\n"));
    expect(up.status).toBe(200);
    const post = await call("POST", "/api/v1/channel/posts", writeKey, { author: "Asha", text: "Notes from the payments review.", files: [up.json.file] });
    expect(post.status).toBe(200);
    expect(post.json.attachments).toHaveLength(1);
    // Only files in the channel upload folder can be attached.
    expect((await call("POST", "/api/v1/channel/posts", writeKey, { author: "Asha", files: ["../../etc/passwd"] })).status).toBe(400);
    expect((await call("POST", "/api/v1/channel/posts", writeKey, { author: "Asha" })).status).toBe(400);
    const feed = await call("GET", "/api/v1/channel/posts?limit=5", readKey);
    expect(feed.status).toBe(200);
    expect(feed.json.entries[0]).toMatchObject({ id: post.json.artifactId, author: "Asha", kind: "note", text: "Notes from the payments review." });
    expect(feed.json.entries[0].attachments).toEqual([expect.objectContaining({ id: post.json.attachments[0] })]);
    expect((await call("GET", "/api/v1/channel/posts?before=soon", readKey)).status).toBe(400);
    expect((await call("GET", "/api/v1/channel/posts", otherKey)).json.entries ?? []).toEqual([]);
    const qs = await call("GET", "/api/v1/channel/questions", readKey);
    expect(Array.isArray(qs.json)).toBe(true);
    expect((await call("POST", "/api/v1/channel/questions/q_missing/answer", writeKey, { text: "yes" })).status).toBe(404);
    const ov = await call("GET", "/api/v1/overview", readKey);
    expect(ov.json.decisions.current).toBe(1);
    expect(typeof ov.json.openQuestions.count).toBe("number");
    expect((await call("GET", "/api/v1/history", readKey)).status).toBe(400);
    expect((await call("GET", "/api/v1/conventions", readKey)).json).toEqual([]);
    expect((await call("POST", "/api/v1/links", writeKey, { from: "nope", to: "x" })).status).toBe(400);
  });
  it("lets a person confirm or reject a mined convention", async () => {
    await kgStore.replaceConventions(shopId, "shop", "review", [{ id: "cnv_r1", projectId: shopId, repo: "shop", kind: "review", rule: 'Reviewers ask: "Log the order id."', support: 3, total: 3, examples: [], confirmed: false }]);
    expect((await call("POST", "/api/v1/conventions/cnv_r1/review", readKey, { verdict: "confirm" })).status).toBe(401);
    expect((await call("POST", "/api/v1/conventions/cnv_r1/review", writeKey, { verdict: "maybe" })).status).toBe(400);
    expect((await call("POST", "/api/v1/conventions/cnv_nope/review", writeKey, { verdict: "confirm" })).status).toBe(404);
    expect((await call("POST", "/api/v1/conventions/cnv_r1/review", otherKey, { verdict: "confirm" })).status).toBe(404);
    const ok = await call("POST", "/api/v1/conventions/cnv_r1/review", writeKey, { verdict: "confirm", author: "ana", rule: "Log the order id in every payment log line." });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ confirmed: true, reviewedBy: "ana", rule: "Log the order id in every payment log line." });
    expect((await call("POST", "/api/v1/conventions/cnv_r1/review", writeKey, { verdict: "reject", rule: "other words" })).status).toBe(400);
    expect((await call("POST", "/api/v1/conventions/cnv_r1/review", writeKey, { verdict: "reopen" })).json).toMatchObject({ confirmed: false, rejected: false });
    await kgStore.replaceConventions(shopId, "shop", "commit", [{ id: "cnv_c1", projectId: shopId, repo: "shop", kind: "commit", rule: "Commit titles are 72 characters or fewer.", support: 9, total: 10, examples: [], confirmed: false }]);
    expect((await call("POST", "/api/v1/conventions/cnv_c1/review", writeKey, { verdict: "confirm" })).status).toBe(400);
    expect((await call("POST", "/api/v1/conventions/cnv_c1/review", writeKey, { verdict: "reject" })).json).toMatchObject({ rejected: true });
    expect((await call("POST", "/api/v1/conventions/mine", writeKey)).status).toBe(501);
    expect((await call("GET", "/api/v1/changes?by=team", readKey)).status).toBe(400);
    expect((await call("GET", "/api/v1/changes?from=yesterday", readKey)).status).toBe(400);
    const ch = await call("GET", "/api/v1/changes?by=epic&bucket=month", readKey);
    expect(ch.status).toBe(200);
    expect(ch.json).toMatchObject({ by: "epic", bucket: "month" });
  });
});
