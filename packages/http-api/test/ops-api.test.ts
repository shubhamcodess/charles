import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_WEIGHTS, type LearnReport } from "@kg/ranking";
import { HashingEmbedder } from "@kg/inference";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";
import type { WeightsStore } from "../src/index.js";
import { caller, startServer, TOKEN, type TestServer } from "./helpers.js";

async function seedPage(s: TestServer, projectId: string, title: string, text: string, acl?: string[]) {
  const src = (await s.store.listSources(projectId))[0] ?? (await s.admin.addSource({ projectId, kind: "folder", name: "wiki", route: "local", root: { path: "/tmp" } }));
  const run = await IngestRun.open(s.store, projectId);
  await new Ingestor(s.store).ingest(run, src, {
    externalId: `page:${title}`, kind: "page", title, authors: ["raj"], updatedAt: "2026-11-01T00:00:00.000Z", ...(acl ? { acl } : {}),
    blocks: [{ headingPath: [title], text }],
  });
  const art = (await s.store.listArtifacts(projectId)).find((a) => a.title === title)!;
  const seg = (await s.store.listSegmentsByArtifact(art.id))[0]!;
  return { src, art, seg };
}

describe("jobs API", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  let key: string;
  let readKey: string;
  let projectId: string;
  let sourceId: string;
  beforeAll(async () => {
    s = await startServer();
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    const other = await s.admin.createProject(org.id, "Other");
    projectId = p.id;
    key = (await s.admin.createApiKey(p.id, "writer", ["write"])).key;
    readKey = (await s.admin.createApiKey(p.id, "reader", ["read"])).key;
    sourceId = (await s.admin.addSource({ projectId, kind: "folder", name: "wiki", route: "local", root: { path: "/tmp" } })).id;
    await s.runner.enqueue(other.id, "verify", {});
  });
  afterAll(() => s.close());

  it("pages and filters jobs, newest first, without claim tokens", async () => {
    const a = await s.runner.enqueue(projectId, "embed", {});
    await new Promise((r) => setTimeout(r, 5));
    const b = await s.runner.enqueue(projectId, "media", { sourceId, doc: { title: "standup.mp4", externalId: "file:standup.mp4", text: "long transcript" } });
    const all = await call("GET", "/api/v1/jobs", { key: readKey });
    expect(all.json.total).toBe(2);
    expect(all.json.items.map((j: { id: string }) => j.id)).toEqual([b.id, a.id]);
    expect(all.json.items[0].payload.doc).toEqual({ title: "standup.mp4", externalId: "file:standup.mp4" });
    expect((await call("GET", "/api/v1/jobs?kind=media", { key: readKey })).json.total).toBe(1);
    expect((await call("GET", "/api/v1/jobs?limit=1&offset=1", { key: readKey })).json.items[0].id).toBe(a.id);
    expect((await call("GET", "/api/v1/jobs?state=sleeping", { key: readKey })).status).toBe(400);
    expect((await call("GET", `/api/v1/jobs/${a.id}`, { key: readKey })).json.state).toBe("queued");
    const claimed = await s.store.claimJob({ heavyAllowed: true, kinds: ["embed"] });
    const one = await call("GET", `/api/v1/jobs/${claimed!.id}`, { key: readKey });
    expect(one.json.claimId).toBeUndefined();
    expect(one.json.leaseUntil).toBeDefined();
    await s.store.finishJob(a.id, "failed", "worker unreachable", claimed!.claimId);
  });

  it("cancels queued jobs and retries failed or cancelled ones", async () => {
    const jobs = (await call("GET", "/api/v1/jobs", { key: readKey })).json.items as Array<{ id: string; kind: string; state: string }>;
    const media = jobs.find((j) => j.kind === "media")!;
    const failed = jobs.find((j) => j.state === "failed")!;
    expect((await call("POST", `/api/v1/jobs/${media.id}/cancel`, { key: readKey })).status).toBe(401);
    expect((await call("POST", `/api/v1/jobs/${media.id}/cancel`, { key })).json.state).toBe("cancelled");
    expect((await call("POST", `/api/v1/jobs/${media.id}/cancel`, { key })).status).toBe(409);
    const retried = await call("POST", `/api/v1/jobs/${failed.id}/retry`, { key });
    expect(retried.json).toMatchObject({ state: "queued", attempts: 0 });
    expect(retried.json.payload.lastError).toBe("worker unreachable");
    expect((await call("POST", `/api/v1/jobs/${failed.id}/retry`, { key })).status).toBe(409);
    expect((await call("POST", "/api/v1/jobs/job_missing/retry", { key })).status).toBe(404);
  });

  it("keeps a source's sync history, and never shows another project's jobs", async () => {
    await call("POST", `/api/v1/sources/${sourceId}/sync`, { key });
    const h = await call("GET", `/api/v1/sources/${sourceId}/history`, { key: readKey });
    expect(h.json.source).toMatchObject({ id: sourceId, name: "wiki" });
    expect(h.json.syncs.total).toBe(1);
    expect(h.json.syncs.items[0].state).toBe("queued");
    const other = (await s.store.listJobs((await s.store.listProjects()).find((p) => p.name === "Other")!.id))[0]!;
    expect((await call("GET", `/api/v1/jobs/${other.id}`, { key: readKey })).status).toBe(404);
    expect((await call("POST", `/api/v1/jobs/${other.id}/cancel`, { key })).status).toBe(404);
  });

  it("counts jobs per state under the list's filters", async () => {
    const all = await call("GET", "/api/v1/jobs", { key: readKey });
    expect(all.json.counts).toMatchObject({ queued: 2, cancelled: 1, failed: 0 });
    expect(Object.values(all.json.counts as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(all.json.total);
    const media = await call("GET", "/api/v1/jobs?kind=media&state=failed", { key: readKey });
    expect(media.json.total).toBe(0);
    expect(media.json.counts).toMatchObject({ cancelled: 1, queued: 0 });
  });

  it("shows local run coverage without exposing the encrypted checkpoint", async () => {
    const source = (await s.store.getSource(sourceId))!;
    const completedAt = source.createdAt;
    const lastRun = { completedAt, documents: 7, unchanged: 4, requests: 9, partialFields: ["images"], scopeGeneration: 1 };
    await s.store.upsertSource({ ...source, id: "src_coverage", kind: "confluence", route: "rest-token", root: { scopeMode: "space" },
      lastRun, lastInventoryAt: completedAt, encryptedBackfill: "fixture-checkpoint" });
    const st = await call("GET", "/api/v1/sources/src_coverage/status", { key: readKey });
    expect(st.json.source).toMatchObject({ hasCheckpoint: true, lastInventoryAt: completedAt, scopeMode: "space", lastRun });
    expect(JSON.stringify(st.json)).not.toContain("fixture-checkpoint");
    const list = await call("GET", "/api/v1/sources", { key: readKey });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.json)).not.toContain("fixture-checkpoint");
  });

  it("tells one source's status: what it holds, its media work and the sync under way", async () => {
    await seedPage(s, projectId, "Payout cutoff", "Payouts close at 17:00 IST.");
    const st = await call("GET", `/api/v1/sources/${sourceId}/status`, { key: readKey });
    expect(st.status).toBe(200);
    expect(st.json.source).toMatchObject({ id: sourceId, name: "wiki", kind: "folder", partialFields: [], hasCredential: false });
    expect(st.json.counts).toEqual({ artifacts: 1, segments: 1 });
    expect(st.json.kinds).toEqual({ page: 1 });
    expect(st.json.modalities).toEqual({ text: 1 });
    expect(st.json.media).toMatchObject({ cancelled: 1, queued: 0 });
    expect(st.json.syncs).toMatchObject({ queued: 1 });
    expect(st.json.syncing.state).toBe("queued");
    expect(st.json.source.root).toBeUndefined();
    expect((await call("GET", "/api/v1/sources/src_missing/status", { key: readKey })).status).toBe(404);
  });
});

describe("artifacts list", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  let projectId = "";
  let all = "";
  let some = "";
  beforeAll(async () => {
    s = await startServer({}, { central: true });
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    projectId = (await s.admin.createProject(org.id, "Shop")).id;
    all = (await s.admin.createApiKey(projectId, "all", ["read"], ["*"])).key;
    some = (await s.admin.createApiKey(projectId, "some", ["read"], ["group:eng"])).key;
    await seedPage(s, projectId, "Refund design", "Refunds post to the ledger.");
    await seedPage(s, projectId, "Salary bands", "Bands by level.", ["group:hr"]);
    await seedPage(s, projectId, "Refund runbook", "Retry the ledger call.", ["group:eng"]);
  });
  afterAll(() => s.close());

  it("lists what the caller may read, paged, by source, kind and title words", async () => {
    const everything = await call("GET", "/api/v1/artifacts", { key: all });
    expect(everything.json.total).toBe(3);
    expect(everything.json.items[0]).toMatchObject({ kind: "page", version: 1, status: "live", media: false });
    expect(everything.json.items[0].acl).toBeUndefined();
    const mine = await call("GET", "/api/v1/artifacts", { key: some });
    expect(mine.json.total).toBe(2);
    expect(mine.json.items.map((a: { title: string }) => a.title).sort()).toEqual(["Refund design", "Refund runbook"]);
    expect((await call("GET", "/api/v1/artifacts?q=refund%20run", { key: some })).json.items.map((a: { title: string }) => a.title)).toEqual(["Refund runbook"]);
    expect((await call("GET", "/api/v1/artifacts?kind=issue", { key: all })).json.total).toBe(0);
    expect((await call("GET", "/api/v1/artifacts?kind=nonsense", { key: all })).json.total).toBe(0);
    expect((await call("GET", "/api/v1/artifacts?kind=Not%20a%20kind", { key: all })).status).toBe(400);
    expect((await call("GET", "/api/v1/artifacts?source=src_none", { key: all })).json.total).toBe(0);
    const paged = await call("GET", "/api/v1/artifacts?limit=1&offset=1", { key: all });
    expect(paged.json).toMatchObject({ total: 3, limit: 1, offset: 1 });
    expect(paged.json.items).toHaveLength(1);
  });

  it("gives a central-mode viewer a source's status without counts", async () => {
    const src = (await s.store.listSources(projectId))[0]!;
    await s.store.upsertSource({ ...src, kind: "confluence", route: "rest-token", root: { scopeMode: "tree" },
      lastInventoryAt: src.createdAt, encryptedBackfill: "fixture-checkpoint",
      lastRun: { completedAt: src.createdAt, documents: 7, unchanged: 4, requests: 9, partialFields: ["images"], scopeGeneration: 1 } });
    const st = await call("GET", `/api/v1/sources/${src.id}/status`, { key: some });
    expect(st.json.source.id).toBe(src.id);
    for (const field of ["lastRun", "lastInventoryAt", "hasCheckpoint", "encryptedBackfill", "scopeMode"]) expect(st.json.source).not.toHaveProperty(field);
    const listed = (await call("GET", "/api/v1/sources", { key: some })).json.find((item: { id: string }) => item.id === src.id);
    expect(listed.id).toBe(src.id);
    for (const field of ["lastRun", "lastInventoryAt", "encryptedBackfill"]) expect(listed).not.toHaveProperty(field);
    expect(st.json.counts).toBeUndefined();
    expect(st.json.kinds).toBeUndefined();
  });
});

describe("media API without a data folder", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({}, { central: true });
  });
  afterAll(() => s.close());

  it("answers 501", async () => {
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    const k = (await s.admin.createApiKey(p.id, "x", ["read"], ["*"])).key;
    expect((await caller(s.base)("GET", "/api/v1/blobs/seg_x", { key: k })).status).toBe(501);
  });
});

describe("media API with files", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  const keys: Record<string, string> = {};
  let openSeg = "";
  let secretSeg = "";
  let imageArt = "";
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
  beforeAll(async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "kg-media-"));
    s = await startServer({ dataDir }, { central: true });
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    const other = await s.admin.createProject(org.id, "Other");
    keys.everyone = (await s.admin.createApiKey(p.id, "contractor", ["read"])).key;
    keys.payments = (await s.admin.createApiKey(p.id, "asha", ["read"], ["group:payments"])).key;
    keys.other = (await s.admin.createApiKey(other.id, "x", ["read"], ["*"])).key;
    await mkdir(join(dataDir, "blobs", "sha256", "ab"), { recursive: true });
    await writeFile(join(dataDir, "blobs", "sha256", "ab", "abc.mp4"), bytes);
    await writeFile(join(dataDir, "blobs", "sha256", "ab", "abd.png"), bytes.subarray(0, 10));
    const open = await seedPage(s, p.id, "Standup", "We agreed to ship refunds on Friday.");
    const secret = await seedPage(s, p.id, "Fraud review", "Refunds above 900 euros wait for risk.", ["group:payments"]);
    await s.store.upsertArtifact({ ...open.art, blob: "blobs/sha256/ab/abc.mp4" });
    await s.store.upsertSegments([{ ...open.seg, locator: { ...open.seg.locator, timeStart: 42.5 } }]);
    await s.store.upsertArtifact({ ...secret.art, blob: "blobs/sha256/ab/abc.mp4" });
    const img = await seedPage(s, p.id, "Diagram", "The refund flow diagram.");
    await s.store.upsertArtifact({ ...img.art, blob: "blobs/sha256/ab/abd.png" });
    const escape = await seedPage(s, p.id, "Escape", "A blob path that leaves the data folder.");
    await s.store.upsertArtifact({ ...escape.art, blob: "../../etc/passwd" });
    openSeg = open.seg.id;
    secretSeg = secret.seg.id;
    imageArt = img.art.id;
  });
  afterAll(() => s.close());

  it("serves a recording with ranges, and hides what the viewer may not read", async () => {
    const full = await fetch(`${s.base}/api/v1/blobs/${openSeg}`, { headers: { authorization: `Bearer ${keys.everyone}` } });
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp4");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
    const part = await fetch(`${s.base}/api/v1/blobs/${openSeg}`, { headers: { authorization: `Bearer ${keys.everyone}`, range: "bytes=10-19" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect(Buffer.from(await part.arrayBuffer())).toEqual(bytes.subarray(10, 20));
    const tail = await fetch(`${s.base}/api/v1/blobs/${openSeg}`, { headers: { authorization: `Bearer ${keys.everyone}`, range: "bytes=-5" } });
    expect(Buffer.from(await tail.arrayBuffer())).toEqual(bytes.subarray(995));
    const bad = await fetch(`${s.base}/api/v1/blobs/${openSeg}`, { headers: { authorization: `Bearer ${keys.everyone}`, range: "bytes=2000-" } });
    expect(bad.status).toBe(416);
    expect((await call("GET", `/api/v1/blobs/${secretSeg}`, { key: keys.everyone })).status).toBe(404);
    expect((await fetch(`${s.base}/api/v1/blobs/${secretSeg}`, { headers: { authorization: `Bearer ${keys.payments}` } })).status).toBe(200);
    expect((await call("GET", `/api/v1/blobs/${openSeg}`, { key: keys.other })).status).toBe(404);
    expect((await call("GET", `/api/v1/blobs/${imageArt}`, { key: keys.everyone })).headers.get("content-type")).toBe("image/png");
    const esc = (await s.store.listArtifacts((await s.store.getSegments([openSeg]))[0]!.projectId)).find((a) => a.title === "Escape")!;
    expect((await call("GET", `/api/v1/blobs/${esc.id}`, { key: keys.everyone })).status).toBe(404);
  });

  it("signs links a browser can play, opening at the moment's second", async () => {
    const link = await call("POST", `/api/v1/blobs/${openSeg}/link`, { key: keys.everyone });
    expect(link.status).toBe(200);
    expect(link.json.url).toMatch(/#t=42$/);
    expect(link.json.timeStart).toBe(42.5);
    expect(link.json.contentType).toBe("video/mp4");
    const url = link.json.url.split("#")[0];
    expect((await fetch(s.base + url)).status).toBe(200);
    expect((await fetch(s.base + url.replace(/sig=[^&]+/, "sig=forged"))).status).toBe(401);
    expect((await fetch(s.base + url.replace(openSeg, secretSeg))).status).toBe(401);
    const expired = url.replace(/exp=\d+/, "exp=1");
    expect((await fetch(s.base + expired)).status).toBe(401);
    expect((await call("POST", `/api/v1/blobs/${secretSeg}/link`, { key: keys.everyone })).status).toBe(404);
  });
});

describe("MCP sign-in API", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  let adminKey: string;
  let readKey: string;
  let sourceId: string;
  const seen: { redirect?: string; code?: string } = {};
  beforeAll(async () => {
    s = await startServer({
      signInFlows: {
        start: async (o) => {
          seen.redirect = o.redirectUrl;
          await o.persist(JSON.stringify({ tokens: { refresh_token: "rt-secret-value" } }));
          return { authorizationUrl: `https://auth.example/authorize?state=${o.state}` };
        },
        finish: async (o) => {
          seen.code = o.code;
          if (o.code === "bad") throw new Error("invalid_grant");
          return ["search", "getPage"];
        },
      },
    });
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    adminKey = (await s.admin.createApiKey(p.id, "owner", ["admin"])).key;
    readKey = (await s.admin.createApiKey(p.id, "reader", ["read"])).key;
    sourceId = (await s.admin.addSource({ projectId: p.id, kind: "confluence", name: "wiki", route: "mcp-oauth", root: { mcpUrl: "https://mcp.example/v1/sse" } })).id;
  });
  afterAll(() => s.close());

  it("hands back the provider's address and finishes on the callback, once", async () => {
    expect((await call("POST", `/api/v1/sources/${sourceId}/signin`, { key: readKey })).status).toBe(401);
    const started = await call("POST", `/api/v1/sources/${sourceId}/signin`, { key: adminKey });
    expect(started.json.state).toBe("pending");
    expect(seen.redirect).toBe(`${s.base}/api/v1/signin/callback`);
    expect(started.text).not.toContain("rt-secret-value");
    const state = new URL(started.json.authorizationUrl).searchParams.get("state")!;
    expect((await call("GET", `/api/v1/sources/${sourceId}/signin`, { key: readKey })).json.state).toBe("pending");
    expect((await call("GET", "/api/v1/signin/callback?state=unknown&code=x")).status).toBe(400);
    const back = await call("GET", `/api/v1/signin/callback?state=${state}&code=good`);
    expect(back.status).toBe(200);
    expect(back.text).toContain("signed in");
    expect(seen.code).toBe("good");
    const status = await call("GET", `/api/v1/sources/${sourceId}/signin`, { key: readKey });
    expect(status.json).toMatchObject({ state: "signed-in", tools: ["search", "getPage"] });
    expect((await call("GET", `/api/v1/signin/callback?state=${state}&code=good`)).status).toBe(400);
    const src = (await call("GET", "/api/v1/sources", { key: readKey })).json[0];
    expect(src.hasCredential).toBe(true);
    expect(JSON.stringify(src)).not.toContain("rt-secret-value");
  });

  it("records a refused sign-in without echoing markup", async () => {
    const started = await call("POST", `/api/v1/sources/${sourceId}/signin`, { key: adminKey });
    const state = new URL(started.json.authorizationUrl).searchParams.get("state")!;
    const back = await call("GET", `/api/v1/signin/callback?state=${state}&error=${encodeURIComponent("<script>x</script>")}`);
    expect(back.status).toBe(400);
    expect(back.text).not.toContain("<script>x");
    expect((await call("GET", `/api/v1/sources/${sourceId}/signin`, { key: readKey })).json.state).toBe("failed");
  });
});

class FakeWeights implements WeightsStore {
  applied = new Map<string, LearnReport>();
  get(projectId: string) {
    const r = this.applied.get(projectId);
    return r ? { weights: r.proposed, appliedAt: "2026-12-01T00:00:00.000Z", pairs: r.pairs, queries: r.queries, heldOut: r.heldOut } : undefined;
  }
  weights(projectId: string) {
    return this.applied.get(projectId)?.proposed;
  }
  async apply(projectId: string, r: LearnReport) {
    this.applied.set(projectId, r);
  }
  async reset(projectId: string) {
    this.applied.delete(projectId);
  }
}

describe("ranking and query log API", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  let adminKey: string;
  let readKey: string;
  let limitedAdmin: string;
  let secretSeg = "";
  let openSeg = "";
  beforeAll(async () => {
    s = await startServer({ weights: new FakeWeights() }, { central: true });
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    adminKey = (await s.admin.createApiKey(p.id, "owner", ["admin"], ["*"])).key;
    limitedAdmin = (await s.admin.createApiKey(p.id, "lead", ["admin"])).key;
    readKey = (await s.admin.createApiKey(p.id, "reader", ["read"])).key;
    openSeg = (await seedPage(s, p.id, "Runbook", "Refunds go out in two days.")).seg.id;
    secretSeg = (await seedPage(s, p.id, "Fraud", "Refunds above 900 euros wait.", ["group:payments"])).seg.id;
    await s.store.logQuery({ id: "q_1", projectId: p.id, tool: "search", query: "refund timing", at: "2026-12-01T00:00:00.000Z", resultIds: [openSeg, secretSeg], features: { [openSeg]: { semantic: 1 } }, helpful: [secretSeg] });
  });
  afterAll(() => s.close());

  it("shows, proposes, refuses to apply a weak proposal, and resets", async () => {
    const shown = await call("GET", "/api/v1/rank", { key: readKey });
    expect(shown.json).toEqual({ learned: false, weights: DEFAULT_WEIGHTS, defaults: DEFAULT_WEIGHTS });
    expect((await call("POST", "/api/v1/rank/learn", { key: readKey })).status).toBe(401);
    const learned = await call("POST", "/api/v1/rank/learn", { key: adminKey });
    expect(learned.json.recommended).toBe(false);
    expect(learned.json.reason).toMatch(/not enough feedback/);
    expect((await call("POST", "/api/v1/rank/apply", { key: adminKey })).status).toBe(409);
    expect((await call("POST", "/api/v1/rank/reset", { key: adminKey })).json.learned).toBe(false);
  });

  it("lists the query log without features, and without ids the viewer may not read", async () => {
    expect((await call("GET", "/api/v1/queries", { key: readKey })).status).toBe(401);
    const all = await call("GET", "/api/v1/queries", { key: adminKey });
    expect(all.json.total).toBe(1);
    expect(all.json.items[0].features).toBeUndefined();
    expect(all.json.items[0].resultIds).toEqual([openSeg, secretSeg]);
    const limited = await call("GET", "/api/v1/queries", { key: limitedAdmin });
    expect(limited.json.items[0].resultIds).toEqual([openSeg]);
    expect(limited.json.items[0].helpful).toEqual([]);
  });
});

describe("snapshots API", () => {
  let a: TestServer;
  let b: TestServer;
  let projectId = "";
  const embedder = new HashingEmbedder(64);
  beforeAll(async () => {
    const dirA = await mkdtemp(join(tmpdir(), "kg-snap-a-"));
    const dirB = await mkdtemp(join(tmpdir(), "kg-snap-b-"));
    a = await startServer({ operator: { open: true }, snapshots: { blobRoot: dirA, workDir: join(dirA, "work"), embedding: { model: embedder.model, dimensions: 64 } } });
    b = await startServer({ operator: { token: TOKEN }, snapshots: { blobRoot: dirB, workDir: join(dirB, "work"), embedding: { model: "another-model", dimensions: 64 } } });
    const org = await a.admin.createOrganization("Org");
    projectId = (await a.admin.createProject(org.id, "Shop")).id;
    await seedPage(a, projectId, "Runbook", "Refunds go out in two days.");
    await embedPending(a.store, embedder, projectId);
    await a.admin.createApiKey(projectId, "agent", ["read"]);
  });
  afterAll(async () => {
    await a.close();
    await b.close();
  });

  it("downloads a project as a tar and imports it on another server", async () => {
    const res = await fetch(`${a.base}/api/v1/admin/projects/${projectId}/snapshot`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-tar");
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="prj_/);
    const tar = Buffer.from(await res.arrayBuffer());
    expect(tar.toString("latin1")).toContain("manifest.json");
    const call = caller(b.base);
    expect((await call("POST", "/api/v1/admin/snapshots", { raw: tar })).status).toBe(401);
    const imported = await call("POST", "/api/v1/admin/snapshots?org=org_team", { key: TOKEN, raw: tar });
    expect(imported.status).toBe(200);
    expect(imported.json.project).toBe(projectId);
    expect(imported.json.needEmbedding).toBeGreaterThan(0);
    expect(imported.json.reembedJobId).toMatch(/^job_/);
    expect((await b.store.getProject(projectId))?.organizationId).toBe("org_team");
    expect((await b.store.listArtifacts(projectId)).map((x) => x.title)).toEqual(["Runbook"]);
    expect(await b.store.listApiKeys(projectId)).toEqual([]);
    expect((await call("POST", "/api/v1/admin/snapshots", { key: TOKEN, raw: tar })).status).toBe(409);
    expect((await call("POST", "/api/v1/admin/snapshots?replace=true", { key: TOKEN, raw: tar })).status).toBe(200);
  });

  it("refuses an archive that is not a snapshot or reaches outside its folder", async () => {
    const call = caller(b.base);
    expect((await call("POST", "/api/v1/admin/snapshots", { key: TOKEN, raw: Buffer.from("hello") })).status).toBe(400);
    const evil = tarWith("../escape.txt", "x");
    const r = await call("POST", "/api/v1/admin/snapshots", { key: TOKEN, raw: evil });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/refusing/);
  });
});

/** A one-file ustar archive, built by hand so a test can put any name in it. */
function tarWith(name: string, content: string): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(content.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write("0", 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  const body = Buffer.alloc(512, 0);
  body.write(content);
  return Buffer.concat([h, body, Buffer.alloc(1024, 0)]);
}

describe("GitHub repository and branch pickers", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  let adminKey: string;
  let writeKey: string;
  const seen: Array<{ url: string; auth: string | null }> = [];
  const PAT = "github_pat_0123456789abcdefSECRET";
  const repo = (owner: string, name: string, extra: object = {}) => ({ name, full_name: `${owner}/${name}`, owner: { login: owner }, private: true, archived: false, default_branch: "main", clone_url: `https://github.com/${owner}/${name}.git`, ...extra });
  const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...(init.headers as object) }, ...init });
  beforeAll(async () => {
    s = await startServer({
      githubFetch: async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get("authorization");
        seen.push({ url, auth });
        if (auth !== `Bearer ${PAT}`) return json({ message: "Bad credentials" }, { status: 401 });
        const u = new URL(url);
        if (u.pathname === "/user/repos" && u.searchParams.get("page") !== "2")
          return json([repo("acme", "shop-api"), repo("acme", "shop-web")], { headers: { link: `<https://api.github.com/user/repos?per_page=100&page=2>; rel="next"` } });
        if (u.pathname === "/user/repos") return json([repo("someone", "notes", { private: false, default_branch: "trunk" })]);
        if (u.pathname === "/repos/acme/shop-api") return json({ default_branch: "main" });
        if (u.pathname === "/repos/acme/shop-api/branches") return json([{ name: "feature/x", protected: false }, { name: "main", protected: true }, { name: "develop", protected: false }]);
        return json({ message: "Not Found" }, { status: 404 });
      },
    });
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    adminKey = (await s.admin.createApiKey(p.id, "owner", ["admin"])).key;
    writeKey = (await s.admin.createApiKey(p.id, "writer", ["write"])).key;
  });
  afterAll(() => s.close());

  it("lists every repository the token reaches, across pages, and never echoes the token", async () => {
    expect((await call("POST", "/api/v1/sources/github/repos", { key: writeKey, body: { token: PAT } })).status).toBe(401);
    const r = await call("POST", "/api/v1/sources/github/repos", { key: adminKey, body: { token: PAT } });
    expect(r.status).toBe(200);
    expect(r.json.repos.map((x: { fullName: string }) => x.fullName)).toEqual(["acme/shop-api", "acme/shop-web", "someone/notes"]);
    expect(r.json.repos[2]).toMatchObject({ owner: "someone", private: false, defaultBranch: "trunk", cloneUrl: "https://github.com/someone/notes.git" });
    expect(r.json.truncated).toBe(false);
    expect(r.text).not.toContain(PAT);
    expect(seen[0]!.url).toContain("affiliation=owner%2Ccollaborator%2Corganization_member");
  });

  it("lists a repository's branches with the default first", async () => {
    const r = await call("POST", "/api/v1/sources/github/branches", { key: adminKey, body: { token: PAT, owner: "acme", repo: "shop-api" } });
    expect(r.json.defaultBranch).toBe("main");
    expect(r.json.branches.map((b: { name: string }) => b.name)).toEqual(["main", "develop", "feature/x"]);
    expect(r.json.branches[0].protected).toBe(true);
  });

  it("turns GitHub's refusals into short errors without the token", async () => {
    const bad = await call("POST", "/api/v1/sources/github/repos", { key: adminKey, body: { token: "wrong-token-value" } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/did not accept the token.*Bad credentials/);
    expect(bad.text).not.toContain("wrong-token-value");
    expect((await call("POST", "/api/v1/sources/github/branches", { key: adminKey, body: { token: PAT, owner: "acme", repo: "gone" } })).status).toBe(404);
    expect((await call("POST", "/api/v1/sources/github/branches", { key: adminKey, body: { token: PAT, owner: "../etc", repo: "x" } })).status).toBe(400);
    expect((await call("POST", "/api/v1/sources/github/repos", { key: adminKey, body: { token: PAT, apiUrl: "http://github.internal/api/v3" } })).json.error).toMatch(/https/);
    expect((await call("POST", "/api/v1/sources/github/repos", { key: adminKey, body: {} })).status).toBe(400);
  });
});

describe("recorded decisions list", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  let key: string;
  beforeAll(async () => {
    s = await startServer();
    call = caller(s.base);
    const org = await s.admin.createOrganization("Org");
    const p = await s.admin.createProject(org.id, "Shop");
    key = (await s.admin.createApiKey(p.id, "writer", ["write"])).key;
  });
  afterAll(() => s.close());

  it("lists decisions newest first with their scopes, and shows what held as of a date", async () => {
    const first = await call("POST", "/api/v1/decisions", { key, body: { statement: "The outbox relay retries three times.", scope: ["OutboxRelay"], decidedAt: "2026-09-01T00:00:00.000Z" } });
    expect(first.status).toBe(200);
    const second = await call("POST", "/api/v1/decisions", { key, body: { statement: "The outbox relay backs off for an hour.", scope: ["OutboxRelay"], decidedAt: "2026-11-01T00:00:00.000Z", supersedes: [first.json.decision.id] } });
    await call("POST", "/api/v1/decisions", { key, body: { statement: "Refunds over 500 euros need a finance approver.", scope: ["RefundService"], decidedAt: "2026-10-01T00:00:00.000Z" } });
    const all = await call("GET", "/api/v1/decisions/recorded", { key });
    expect(all.json.total).toBe(3);
    expect(all.json.items.map((d: { statement: string }) => d.statement)).toEqual([
      "The outbox relay backs off for an hour.", "Refunds over 500 euros need a finance approver.", "The outbox relay retries three times.",
    ]);
    expect(all.json.items[0].supersedes).toEqual([first.json.decision.id]);
    expect(all.json.items[2]).toMatchObject({ status: "superseded", supersededBy: second.json.decision.id });
    expect(all.json.scopes).toEqual([{ name: "OutboxRelay", count: 2 }, { name: "RefundService", count: 1 }]);
    const scoped = await call("GET", "/api/v1/decisions/recorded?scope=outboxrelay", { key });
    expect(scoped.json.total).toBe(2);
    // On Oct 15 the first decision still held: the one that replaced it came later.
    const then = await call("GET", "/api/v1/decisions/recorded?asOf=2026-10-15", { key });
    expect(then.json.items.map((d: { statement: string }) => d.statement)).toEqual(["Refunds over 500 euros need a finance approver.", "The outbox relay retries three times."]);
    expect(then.json.items[1].status).toBe("accepted");
    expect(then.json.items[1].supersededBy).toBeUndefined();
    expect((await call("GET", "/api/v1/decisions/recorded?asOf=soon", { key })).status).toBe(400);
  });

  it("answers 501, not 404, on a server without the ledger or the verifier", async () => {
    const bare = await startServer({ ledger: undefined, verifier: undefined });
    try {
      const org = await bare.admin.createOrganization("Org");
      const p = await bare.admin.createProject(org.id, "Shop");
      const k = (await bare.admin.createApiKey(p.id, "writer", ["write"])).key;
      const c = caller(bare.base);
      expect((await c("GET", "/api/v1/decisions?query=retries", { key: k })).status).toBe(501);
      expect((await c("POST", "/api/v1/verify", { key: k, body: { id: "seg_x" } })).status).toBe(501);
    } finally {
      await bare.close();
    }
  });
});
