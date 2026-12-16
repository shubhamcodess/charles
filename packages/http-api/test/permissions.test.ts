import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SecretBox } from "@kg/config";
import { HashingEmbedder, HeuristicDecisionModel, LexicalReranker } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { Admin } from "@kg/admin";
import { Ranker } from "@kg/ranking";
import { Channel, Ledger, Verifier } from "@kg/ledger";
import { Ingestor, IngestRun, JobRunner, embedPending } from "@kg/pipeline";
import { createHttpApi } from "../src/index.js";

/**
 * Central mode: the same project, two people. Restricted pages, their segments and the decisions
 * found only in them stay out of every answer for a key whose principals do not match.
 */
let server: Server;
let base: string;
const keys: Record<string, string> = {};
let secretPage = "";
let secretSeg = "";
let openPage = "";
let kgStore: MemoryStore;
let projectId = "";

const call = async (method: string, path: string, key: string, body?: unknown) => {
  const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
};
const blob = (x: unknown) => JSON.stringify(x);

beforeAll(async () => {
  const store = new MemoryStore();
  kgStore = store;
  await store.init();
  const admin = new Admin(store, new SecretBox(SecretBox.generateKey()), { enforcePermissions: true });
  const org = await admin.createOrganization("Org");
  const p = await admin.createProject(org.id, "Shop");
  keys.everyone = (await admin.createApiKey(p.id, "contractor", ["read"])).key;
  keys.payments = (await admin.createApiKey(p.id, "asha", ["write"], ["user:asha", "group:payments"])).key;
  keys.all = (await admin.createApiKey(p.id, "auditor", ["read"], ["*"])).key;
  await expect(admin.createApiKey(p.id, "bad", ["read"], ["payments"])).rejects.toThrow(/not a principal/);

  projectId = p.id;
  const src = await admin.addSource({ projectId: p.id, kind: "folder", name: "wiki", route: "local", root: { path: "/tmp" } });
  const ingestor = new Ingestor(store);
  const run = await IngestRun.open(store, p.id);
  await ingestor.ingest(run, src, {
    externalId: "page:open", kind: "page", title: "Refund runbook", authors: ["raj"], updatedAt: "2026-11-01T00:00:00.000Z",
    blocks: [{ headingPath: ["Refund runbook"], text: "Refunds are issued from the payments console by the support team within two days." }],
  });
  await ingestor.ingest(run, src, {
    externalId: "page:secret", kind: "page", title: "Refund fraud thresholds", authors: ["asha"], updatedAt: "2026-11-02T00:00:00.000Z", acl: ["group:payments"],
    blocks: [{ headingPath: ["Refund fraud thresholds"], text: "We decided that refunds above 900 euros are held for a fraud review by the payments risk desk." }],
  });
  const embedder = new HashingEmbedder(64);
  await embedPending(store, embedder, p.id);
  const ledger = new Ledger(store, embedder);
  const arts = await store.listArtifacts(p.id);
  secretPage = arts.find((a) => a.title === "Refund fraud thresholds")!.id;
  secretSeg = (await store.listSegmentsByArtifact(secretPage))[0]!.id;
  openPage = arts.find((a) => a.title === "Refund runbook")!.id;
  await ledger.record(p.id, { statement: "Refunds above 900 euros are held for a fraud review.", author: "agent:risk", origin: "agent", evidence: [secretSeg] });
  const ranker = new Ranker({ store, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel() });
  const channel = new Channel({ store, ledger, embedder, workDir: await mkdtemp(join(tmpdir(), "kg-acl-")) });
  server = createHttpApi({ store, ranker, admin, jobs: new JobRunner(store), ledger, channel, verifier: new Verifier({ store }), uploadsDir: await mkdtemp(join(tmpdir(), "kg-up-")) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("source permissions in central mode", () => {
  it("leaves restricted content out of search and answers", async () => {
    const q = { query: "refunds fraud review payments", limit: 10 };
    const open = await call("POST", "/api/v1/search", keys.everyone!, q);
    expect(blob(open.json)).toContain("Refund runbook");
    expect(blob(open.json)).not.toContain("900 euros");
    // Asking for everything in the body changes nothing: the viewer comes from the key.
    const sneaky = await call("POST", "/api/v1/search", keys.everyone!, { ...q, viewer: { principals: ["*"] } });
    expect(blob(sneaky.json)).not.toContain("900 euros");
    expect(blob((await call("POST", "/api/v1/search", keys.payments!, q)).json)).toContain("900 euros");
    expect(blob((await call("POST", "/api/v1/search", keys.all!, q)).json)).toContain("900 euros");
    const ask = await call("POST", "/api/v1/ask", keys.everyone!, { question: "What happens to refunds above 900 euros?" });
    expect(blob(ask.json)).not.toContain("900 euros are held");
  });

  it("answers as if restricted pages and segments were not there", async () => {
    expect((await call("GET", `/api/v1/artifacts/${secretPage}`, keys.everyone!)).status).toBe(404);
    expect((await call("GET", `/api/v1/artifacts/${secretSeg}`, keys.everyone!)).status).toBe(404);
    expect((await call("GET", `/api/v1/artifacts/${secretPage}`, keys.payments!)).status).toBe(200);
    expect((await call("POST", "/api/v1/verify", keys.everyone!, { id: secretSeg })).status).toBe(404);
    const ov = await call("GET", "/api/v1/overview", keys.everyone!);
    expect(ov.json.artifactsByKind.page.count).toBe(1);
    expect(ov.json.segments).toBeUndefined();
  });

  it("finds the full id behind a short one only where the key can read it", async () => {
    const short = (id: string) => id.slice(id.indexOf("_") + 1, id.indexOf("_") + 9);
    expect((await call("GET", `/api/v1/resolve?kind=artifact&id=${short(openPage)}`, keys.everyone!)).json).toEqual({ id: openPage });
    // A restricted page and its passages answer exactly like ids that do not exist.
    const hidden = await call("GET", `/api/v1/resolve?kind=artifact&id=${short(secretPage)}`, keys.everyone!);
    const nothing = await call("GET", "/api/v1/resolve?kind=artifact&id=00000000", keys.everyone!);
    expect([hidden.status, nothing.status]).toEqual([404, 404]);
    expect((await call("GET", `/api/v1/resolve?kind=segment&id=${short(secretSeg)}`, keys.everyone!)).status).toBe(404);
    expect((await call("GET", `/api/v1/resolve?kind=artifact&id=${short(secretPage)}`, keys.payments!)).json).toEqual({ id: secretPage });
    expect((await call("GET", `/api/v1/resolve?kind=segment&id=${short(secretSeg)}`, keys.payments!)).json).toEqual({ id: secretSeg });
    // A page id under the segment kind finds nothing; bad input says what is wrong.
    expect((await call("GET", `/api/v1/resolve?kind=segment&id=${short(openPage)}`, keys.all!)).status).toBe(404);
    expect((await call("GET", "/api/v1/resolve?kind=claim&id=abcdef12", keys.all!)).status).toBe(400);
    expect((await call("GET", "/api/v1/resolve?kind=artifact&id=abc", keys.all!)).status).toBe(400);
    expect((await call("GET", "/api/v1/resolve?kind=artifact&id=zzzzzzzz", keys.all!)).status).toBe(400);
    // Two items sharing the first characters: the short id is not enough, and more of it is.
    for (const n of ["1", "2"])
      await kgStore.upsertArtifact({ id: `art_abcdef0${n}${"0".repeat(24)}`, projectId, sourceId: "src_none", kind: "page", externalId: `twin:${n}`, title: "Twin", authors: [], version: 1, contentHash: n, status: "live", authority: 0.5, recordedAt: "2026-11-01T00:00:00.000Z" });
    expect((await call("GET", "/api/v1/resolve?kind=artifact&id=abcdef0", keys.all!)).status).toBe(409);
    expect((await call("GET", "/api/v1/resolve?kind=artifact&id=abcdef01", keys.all!)).json).toEqual({ id: `art_abcdef01${"0".repeat(24)}` });
  });

  it("hides restricted passages and decisions resting only on them from the timeline", async () => {
    const theirs = await call("GET", "/api/v1/decisions?query=refunds%20900%20euros", keys.payments!);
    expect(blob(theirs.json)).toContain("900 euros are held");
    expect(blob(theirs.json)).toContain("held for a fraud review.");
    const mine = await call("GET", "/api/v1/decisions?query=refunds%20900%20euros", keys.everyone!);
    expect(blob(mine.json)).not.toContain("900 euros are held");
    expect(blob(mine.json)).not.toContain("held for a fraud review.");
    expect(blob((await call("GET", "/api/v1/channel/questions", keys.everyone!)).json)).not.toContain("900 euros");
  });

  it("applies the same permissions over MCP", async () => {
    const tool = async (key: string, name: string, args: Record<string, unknown>) => {
      const c = new Client({ name: "test", version: "1" });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
      const r = await c.callTool({ name, arguments: args });
      await c.close();
      return (r.content as Array<{ text: string }>)[0]!.text;
    };
    const args = { question: "What happens to refunds above 900 euros?" };
    expect(await tool(keys.everyone!, "ask_context", args)).not.toContain("900 euros are held");
    expect(await tool(keys.payments!, "ask_context", args)).toContain("900 euros are held");
    expect(await tool(keys.everyone!, "read_artifact", { id: secretPage })).not.toContain("900 euros");
    expect(await tool(keys.everyone!, "decisions", { query: "refunds above 900 euros" })).not.toContain("fraud review");
    expect(await tool(keys.payments!, "decisions", { query: "refunds above 900 euros" })).toContain("fraud review");
  });
});
