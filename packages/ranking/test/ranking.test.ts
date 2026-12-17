import { beforeAll, describe, expect, it } from "vitest";
import { now, type Source } from "@kg/core";
import { HashingEmbedder, HeuristicDecisionModel, LexicalReranker } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { StaticCodeGraph, codeSymbol, syncCodeRefs } from "@kg/linking";
import type { CanonicalDocument } from "@kg/connectors";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";
import { Ranker, freshness, reciprocalRankFusion } from "../src/index.js";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const embedder = new HashingEmbedder(128);
let store: MemoryStore;
let ranker: Ranker;

const page = (id: string, title: string, text: string, updatedAt = ago(10), extra: Partial<CanonicalDocument> = {}): CanonicalDocument => ({
  externalId: `page:${id}`, kind: "page", title, authors: ["ana"], updatedAt, createdAt: updatedAt,
  blocks: [{ headingPath: [title], text }], ...extra,
});

const diff = `diff --git a/src/OrderService.java b/src/OrderService.java
--- a/src/OrderService.java
+++ b/src/OrderService.java
@@ -12,0 +13,2 @@ public class OrderService {
+    validate(cart);
+    audit(cart);
`;

beforeAll(async () => {
  store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o1", name: "Org", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o1", name: "Shop", createdAt: now() });
  const conf: Source = { id: "conf", projectId: "p1", kind: "confluence", name: "wiki", route: "rest-token", root: {}, schedule: "manual", createdAt: now() };
  const jira: Source = { ...conf, id: "jira", kind: "jira", name: "jira" };
  const git: Source = { ...conf, id: "git", kind: "git", name: "orders", route: "local" };
  for (const s of [conf, jira, git]) await store.upsertSource(s);

  await syncCodeRefs(store, "p1", new StaticCodeGraph([
    codeSymbol({ repo: "orders", kind: "class", fqn: "com.shop.OrderService", name: "OrderService", path: "src/OrderService.java", lineStart: 1, lineEnd: 40, commit: "c2" }),
    codeSymbol({ repo: "orders", kind: "method", fqn: "com.shop.OrderService", name: "placeOrder", member: "placeOrder", params: "Cart", path: "src/OrderService.java", lineStart: 10, lineEnd: 20, commit: "c2" }),
    codeSymbol({ repo: "orders", kind: "method", fqn: "com.shop.OrderService", name: "cancelOrder", member: "cancelOrder", params: "String", path: "src/OrderService.java", lineStart: 25, lineEnd: 35, commit: "c2" }),
    codeSymbol({ repo: "orders", kind: "class", fqn: "com.shop.InventoryClient", name: "InventoryClient", path: "src/InventoryClient.java", commit: "c2" }),
  ]));

  const ingestor = new Ingestor(store);
  const run = await IngestRun.open(store, "p1");
  await ingestor.upsertEntities(run, [{ kind: "ticket", key: "ORD-7", name: "Validate carts before reserving" }]);

  await ingestor.ingest(run, conf, page("1", "Order placement design", "OrderService.placeOrder validates the cart, then reserves stock through InventoryClient before payment capture. Stock reservation holds items for fifteen minutes."));
  await ingestor.ingest(run, conf, page("2", "Order placement design (old copy)", "OrderService.placeOrder validates the cart, then reserves stock through InventoryClient before payment capture. Stock reservation holds items for fifteen minutes.", ago(900)));
  await ingestor.ingest(run, conf, page("3", "Holiday calendar", "The office is closed on public holidays. Submit leave requests two weeks ahead in the HR portal."));
  await ingestor.ingest(run, conf, page("4", "Office wifi", "Connect to the guest network with the code printed at reception. Printers are on the third floor."));
  await ingestor.ingest(run, conf, page("5", "Payment capture", "Payment capture runs asynchronously after stock reservation succeeds; failures release the reserved stock.", ago(30)));
  await ingestor.ingest(run, jira, {
    externalId: "issue:ORD-7", kind: "issue", title: "ORD-7: Validate carts before reserving", authors: ["raj"], updatedAt: ago(40),
    blocks: [{ headingPath: ["ORD-7"], text: "ORD-7: Validate carts before reserving\nCarts with expired prices must be rejected before any stock is reserved." }],
    metadata: { key: "ORD-7" },
  });
  await ingestor.ingest(run, git, {
    externalId: "commit:abc123", kind: "commit", title: "ORD-7 validate the cart before reserving", authors: ["raj"], updatedAt: ago(35), repo: "orders", commit: "abc123",
    blocks: [{ headingPath: ["ORD-7 validate the cart before reserving"], text: "ORD-7 validate the cart before reserving\n\nsrc/OrderService.java | 2 +" }],
    diff,
  });
  await embedPending(store, embedder, "p1");
  ranker = new Ranker({ store, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel() });
});

describe("ranking primitives", () => {
  it("fuses ranked lists without calibrating scores", () => {
    const fused = reciprocalRankFusion({ a: [{ id: "x", score: 9 }, { id: "y", score: 1 }], b: [{ id: "y", score: 0.2 }, { id: "z", score: 0.1 }] });
    expect(fused[0]!.id).toBe("y");
    expect(fused.map((f) => f.id)).toEqual(["y", "x", "z"]);
  });

  it("decays pages by half-life but never commits or history questions", () => {
    const t = Date.now();
    expect(freshness("page", ago(365), t, false)).toBeCloseTo(0.5, 2);
    expect(freshness("commit", ago(2000), t, false)).toBe(1);
    expect(freshness("page", ago(2000), t, true)).toBe(1);
  });
});

describe("ask_context", () => {
  it("keeps history, local-only and ambiguous scopes offline and preserves local correction on opt-out", async () => {
    let calls = 0;
    const reader = new Ranker({ store, embedder, reranker: new LexicalReranker(), readPage: async () => { calls++; return undefined; } });
    const input = { question: "What does the queue do?", sourceIds: ["conf"], pageId: "999" };
    await reader.ask("p1", { ...input, mode: "local_only" });
    await reader.ask("p1", { ...input, mode: "live", history: true });
    await reader.ask("p1", { ...input, mode: "live", asOf: ago(2) });
    await reader.ask("p1", { ...input, mode: "live", sourceIds: ["conf", "jira"] });
    expect(calls).toBe(0);
    const result = await reader.ask("p1", input);
    expect(calls).toBe(1);
    expect(result.tried.filter((line) => line.startsWith("full-text"))).toHaveLength(2);
    expect(result.items).toEqual([]);
  });
  it("never presents indexed material as live without a provider", async () => {
    const question = "How does placeOrder reserve stock?";
    expect(await ranker.ask("p1", { question, mode: "live" })).toMatchObject({ status: "insufficient", retrieval: "unavailable", items: [] });
    expect(await ranker.ask("p1", { question, mode: "local_only" })).toMatchObject({ status: "ok", retrieval: "local" });
  });
  it("returns cited, linked evidence for a question about code", async () => {
    const pack = await ranker.ask("p1", { question: "How does placeOrder reserve stock?", budgetTokens: 1500 });
    expect(pack.status).toBe("ok");
    const top = pack.items[0]!;
    expect(top.title).toBe("Order placement design");
    expect(top.citation).toContain("Order placement design");
    expect(top.why.join(" ")).toMatch(/mentions OrderService\.placeOrder/);
    expect(top.features.rerank).toBeGreaterThan(0);
    // The stale copy collapses into the newer one.
    expect(pack.items.some((i) => i.title.includes("old copy"))).toBe(false);
    expect(pack.items.some((i) => i.title === "Office wifi")).toBe(false);
    expect(pack.usedTokens).toBeLessThanOrEqual(pack.budgetTokens);
    expect(pack.query.anchors).toContain("OrderService.placeOrder");
    const logs = await store.listQueryLogs("p1");
    expect(logs.some((l) => l.id === pack.queryId && l.resultIds.length === pack.items.length)).toBe(true);
  });

  it("scores with a project's learned weights when it has them", async () => {
    const q = { question: "How does placeOrder reserve stock?", budgetTokens: 1500 };
    const base = await ranker.ask("p1", q);
    const onlyAuthority = { rerank: 0, fusion: 0, freshness: 0, authority: 1, proximity: 0, popularity: 0, verified: 0, statusPenalty: 0.5 };
    const learned = new Ranker({ store, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel(), weightsFor: (p) => (p === "p1" ? onlyAuthority : undefined) });
    const pack = await learned.search("p1", q.question, { limit: 5 });
    const scores = pack.items.map((i) => i.score);
    for (let i = 0; i < pack.items.length; i++) expect(scores[i]).toBeCloseTo(pack.items[i]!.features.authority, 6);
    expect(base.items.length).toBeGreaterThan(0);
  });

  it("says insufficient instead of padding with weak hits", async () => {
    const pack = await ranker.ask("p1", { question: "quantum lasagna telemetry calibration" });
    expect(pack.status).toBe("insufficient");
    expect(pack.items).toHaveLength(0);
    expect(pack.tried.length).toBeGreaterThan(2);
    expect(pack.suggestions.length).toBeGreaterThan(0);
  });

  it("does not exceed an explicit small budget even on the first result", async () => {
    const pack = await ranker.ask("p1", { question: "How does placeOrder reserve stock?", budgetTokens: 20 });
    expect(pack).toMatchObject({ status: "insufficient", truncated: true, items: [], usedTokens: 0, budgetTokens: 20 });
  });

  it("keeps kind and repository constraints on a thin retry", async () => {
    const question = "How long does stock reservation hold items before payment capture?";
    const pack = await ranker.ask("p1", { question, kinds: ["issue"], repos: ["missing-repository"] });
    expect(pack.items).toEqual([]);
    expect(pack.status).toBe("insufficient");
  });

  it("keeps the sources asked for when it widens a thin first pass", async () => {
    const pack = await ranker.ask("p1", { question: "How long does stock reservation hold items before payment capture?", sourceIds: ["jira"] });
    // The wiki answers this best, but only Jira was asked for, even after the retry.
    expect(pack.tried.filter((t) => t.startsWith("full-text")).length).toBe(2);
    expect(pack.items.length).toBeGreaterThan(0);
    for (const it of pack.items) expect((await store.getArtifact(it.artifactId))?.sourceId).toBe("jira");
  });

  it("asks the relevance gate only about results the reranker did not already pass", async () => {
    const strong = (d: string) => d.includes("reserves stock");
    const reranker = { model: "test/split", rerank: async (_q: string, docs: string[]) => docs.map((d) => (strong(d) ? 0.9 : 0.2)) };
    const asked: string[] = [];
    const base = new HeuristicDecisionModel();
    const decisions = Object.assign(Object.create(base) as HeuristicDecisionModel, {
      yesNo: async (q: string, passages: string[]) => { asked.push(...passages); return base.yesNo(q, passages); },
    });
    const r = new Ranker({ store, embedder, reranker, decisions });
    const pack = await r.ask("p1", { question: "How does placeOrder reserve stock?" });
    expect(pack.items.some((i) => i.title === "Order placement design")).toBe(true);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.some(strong)).toBe(false);
  });

  it("flags evidence that mentions code for verification", async () => {
    const pack = await ranker.ask("p1", { question: "How does placeOrder reserve stock?" });
    expect(pack.items.find((i) => i.title === "Order placement design")!.needsVerification).toBe(true);
  });
});

describe("context_for_code", () => {
  it("returns the commit, its ticket and the design page for a method", async () => {
    const pack = await ranker.forCode("p1", { symbolKey: "orders::method::com.shop.OrderService::placeOrder(Cart)" });
    expect(pack.status).toBe("ok");
    const kinds = new Set(pack.items.map((i) => i.kind));
    expect(kinds).toEqual(new Set(["commit", "issue", "page"]));
    expect(pack.items.find((i) => i.kind === "commit")!.why.join(" ")).toMatch(/changes/);
    expect(pack.items.some((i) => i.title === "Holiday calendar")).toBe(false);
    // Each item names the code it is linked to, with where it sits, so a reader can open it.
    const design = pack.items.find((i) => i.kind === "page")!;
    expect(design.code).toContainEqual({ symbolKey: "orders::method::com.shop.OrderService::placeOrder(Cart)", name: "OrderService.placeOrder", kind: "method", repo: "orders", path: "src/OrderService.java", line: 10, exists: true });
  });

  it("resolves a code-graph node id that carries a scan job id", async () => {
    const pack = await ranker.forCode("p1", { nodeId: "job-42::MethodNode::com.shop.OrderService::placeOrder(Cart)" });
    expect(pack.symbols).toContain("orders::method::com.shop.OrderService::placeOrder(Cart)");
    expect(pack.items.length).toBeGreaterThan(0);
  });

  it("is honest when nothing is known about a symbol", async () => {
    const pack = await ranker.forCode("p1", { symbolKey: "orders::method::com.shop.OrderService::nope()" });
    expect(pack.status).toBe("insufficient");
  });
});

describe("search_knowledge", () => {
  it("pages hybrid results", async () => {
    const first = await ranker.search("p1", "stock reservation", { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextOffset).toBe(2);
    const second = await ranker.search("p1", "stock reservation", { limit: 2, offset: 2 });
    expect(second.items.map((i) => i.segmentId)).not.toContain(first.items[0]!.segmentId);
    const onlyIssues = await ranker.search("p1", "stock reserved", { kinds: ["issue"] });
    expect(onlyIssues.items.every((i) => i.kind === "issue")).toBe(true);
  });
});

describe("recordings", () => {
  it("cites the moment and links to it", async () => {
    const s = new MemoryStore();
    await s.init();
    await s.upsertOrganization({ id: "o", name: "o", createdAt: now() });
    await s.upsertProject({ id: "p9", organizationId: "o", name: "Calls", createdAt: now() });
    const src: Source = { id: "rec", projectId: "p9", kind: "folder", name: "recordings", route: "local", root: {}, schedule: "manual", createdAt: now() };
    await s.upsertSource(src);
    const run = await IngestRun.open(s, "p9");
    await new Ingestor(s).ingest(run, src, {
      externalId: "review.mp4", kind: "video", title: "Design review", url: "https://media.example.test/review.mp4", authors: [], updatedAt: ago(2),
      blocks: [
        { headingPath: ["Transcript", "0:00-0:40"], modality: "transcript", standalone: true, locator: { timeStart: 0, timeEnd: 40 }, text: "Asha: the dashboard colours need another pass before the demo." },
        { headingPath: ["Transcript", "1:15-2:05"], modality: "transcript", standalone: true, locator: { timeStart: 75.4, timeEnd: 125 }, text: "Ravi: payment retries go through Kafka so we can replay them after an outage." },
      ],
    });
    await embedPending(s, embedder, "p9");
    const r = new Ranker({ store: s, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel() });
    const pack = await r.ask("p9", { question: "How are payment retries replayed after an outage?", budgetTokens: 800 });
    expect(pack.items[0]!.citation).toBe("Design review (Transcript > 1:15-2:05) https://media.example.test/review.mp4#t=75");
  });
});
