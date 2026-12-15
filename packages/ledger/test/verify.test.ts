import { beforeEach, describe, expect, it } from "vitest";
import { now, type Segment } from "@kg/core";
import { fakeModelSuite } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { StaticCodeGraph, codeSymbol, syncCodeRefs, type CodeFact } from "@kg/linking";
import { CodeIndex, Verifier, extractClaims } from "../src/index.js";

const m = fakeModelSuite(64);
const sym = {
  svc: codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.OrderService", name: "OrderService", commit: "c2" }),
  place: codeSymbol({ repo: "shop", kind: "method", fqn: "com.shop.OrderService", name: "placeOrder", member: "placeOrder", params: "", commit: "c2" }),
  pay: codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.PaymentClient", name: "PaymentClient", commit: "c2" }),
  charge: codeSymbol({ repo: "shop", kind: "method", fqn: "com.shop.PaymentClient", name: "charge", member: "charge", params: "", commit: "c2" }),
  ctl: codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.OrderController", name: "OrderController", commit: "c2" }),
  retry: codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.RetryPolicy", name: "RetryPolicy", commit: "c2" }),
};
const facts: CodeFact[] = [
  { subject: sym.place.symbolKey, predicate: "calls", object: sym.charge.symbolKey },
  { subject: sym.place.symbolKey, predicate: "publishes-to", object: "orders.placed.v2" },
  { subject: sym.svc.symbolKey, predicate: "reads-config", object: "orders.retry.max-attempts" },
  { subject: sym.ctl.symbolKey, predicate: "exposes-route", object: "POST /orders" },
  { subject: sym.ctl.symbolKey, predicate: "exposes-route", object: "GET /orders/{id}" },
  { subject: sym.ctl.symbolKey, predicate: "exposes-route", object: "ANY /orders/export" },
];
const sources = { [sym.retry.symbolKey]: "class RetryPolicy { static final int MAX_ATTEMPTS = 5; retries the payment call 5 times with backoff }" };

let store: MemoryStore;
let graph: StaticCodeGraph;
let verifier: Verifier;

const seg = (id: string, text: string): Segment => ({
  id, projectId: "p1", sourceId: "wiki", artifactId: `art_${id}`, kind: "page", ordinal: 0, modality: "text", text, embedText: text,
  locator: {}, contentHash: id, tokenCount: 20, authority: 0.75, status: "current", verification: "unverified",
  validFrom: now(), validTo: "9999-12-31T23:59:59.999Z", recordedAt: now(), recordEnd: "9999-12-31T23:59:59.999Z",
});

async function verify(id: string, text: string) {
  await store.upsertSegments([seg(id, text)]);
  const [r] = await verifier.verifySegments("p1", [id]);
  return r!;
}

beforeEach(async () => {
  store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o", name: "o", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o", name: "Shop", createdAt: now() });
  // An old scan knew OrderService.cancelOrder and LegacyBilling; the current one does not.
  await syncCodeRefs(store, "p1", new StaticCodeGraph([
    ...Object.values(sym).map((s) => ({ ...s, commit: "c1" })),
    codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.LegacyBilling", name: "LegacyBilling", commit: "c1" }),
  ]));
  graph = new StaticCodeGraph(Object.values(sym), sources, facts);
  await syncCodeRefs(store, "p1", graph);
  verifier = new Verifier({ store, codeGraphFor: async () => graph, decisions: m.decisions });
});

describe("claims", () => {
  it("extracts existence, relations and behaviour from sentences that name code", async () => {
    const idx = await CodeIndex.load(store, "p1");
    const claims = extractClaims(seg("s1", [
      "OrderService.placeOrder calls PaymentClient.charge before saving.",
      "OrderService.placeOrder publishes an event to topic orders.placed.v2.",
      "OrderService reads the config key orders.retry.max-attempts.",
      "OrderController exposes POST /orders and GET /orders/:orderId.",
      "RetryPolicy retries the payment call 5 times.",
      "Nothing about code here, it is 5 degrees.",
    ].join(" ")), idx);
    const by = (p: string) => claims.filter((c) => c.predicate === p);
    expect(by("calls")[0]).toMatchObject({ subject: sym.place.symbolKey, object: sym.charge.symbolKey });
    expect(by("publishes-to")[0]?.object).toBe("orders.placed.v2");
    expect(by("reads-config")[0]?.object).toBe("orders.retry.max-attempts");
    expect(by("exposes-route").map((c) => c.object).sort()).toEqual(["GET /orders/{}", "POST /orders"]);
    expect(by("behaviour")[0]?.subject).toBe(sym.retry.symbolKey);
    expect(by("exists").length).toBeGreaterThanOrEqual(5);
  });
});

describe("verification", () => {
  it("verifies a page whose relations hold in the code", async () => {
    const r = await verify("ok", "OrderService.placeOrder calls PaymentClient.charge and publishes to topic orders.placed.v2. OrderController handles GET /orders/{orderId}.");
    expect(r.state).toBe("verified");
    expect(r.commit).toBe("c2");
    const [s] = await store.getSegments(["ok"]);
    expect(s).toMatchObject({ verification: "verified", verifiedAt: "c2" });
  });

  it("finds drift: a removed class, a missing member, a wrong topic, a wrong config key and a removed route", async () => {
    const cases = {
      removed: "Invoices go through LegacyBilling before they are sent.",
      member: "To cancel, call OrderService.cancelOrder with the order id.",
      topic: "OrderService.placeOrder publishes to topic orders.placed.v1.",
      config: "OrderService reads the config key orders.retry.limit.",
      route: "OrderController exposes DELETE /orders/{id}.",
    };
    for (const [id, text] of Object.entries(cases)) {
      const r = await verify(id, text);
      expect(r.state, id).toBe("drifted");
      expect(r.claims.find((c) => c.verdict === "contradicted")?.evidence, id).toBeTruthy();
    }
  });

  it("takes a route mapped without a verb as serving every verb (D-084)", async () => {
    expect((await verify("any", "OrderController handles GET /orders/export.")).state).toBe("verified");
    expect((await verify("any2", "OrderController handles GET /orders/import.")).state).toBe("drifted");
  });

  it("names a removed method as the method, not as its class", async () => {
    const refund = codeSymbol({ repo: "shop", kind: "method", fqn: "com.shop.OrderService", name: "refundOrder", member: "refundOrder", params: "", commit: "c1" });
    await syncCodeRefs(store, "p1", new StaticCodeGraph([...Object.values(sym), refund]));
    await syncCodeRefs(store, "p1", graph);
    const r = await verify("rm", "To refund, call OrderService.refundOrder with the order id.");
    expect(r.claims.map((c) => c.evidence)).toContain("com.shop.OrderService.refundOrder no longer exists");
  });

  it("checks behaviour against the source with the three-way check and treats unknown code as unverifiable", async () => {
    expect((await verify("b1", "RetryPolicy retries the payment call 5 times with backoff.")).state).toBe("verified");
    expect((await verify("b2", "OrderService always rejects orders over the limit.")).state).toBe("unverifiable");
    expect((await verify("n", "We should talk about the roadmap.")).state).toBe("unverifiable");
  });

  it("caches verdicts per claim and commit, and checks again when the code moves", async () => {
    const first = await verify("c", "OrderService.placeOrder publishes to topic orders.placed.v2.");
    expect(first.claims.every((c) => !c.cached)).toBe(true);
    const again = (await verifier.verifySegments("p1", ["c"]))[0]!;
    expect(again.claims.every((c) => c.cached)).toBe(true);
    // The code moves on: the topic is renamed at c3.
    graph = new StaticCodeGraph(Object.values(sym).map((s) => ({ ...s, commit: "c3" })), sources, facts.map((f) => (f.predicate === "publishes-to" ? { ...f, object: "orders.placed.v3" } : f)));
    const moved = (await verifier.verifySegments("p1", ["c"]))[0]!;
    expect(moved.claims.some((c) => !c.cached)).toBe(true);
    expect(moved.state).toBe("drifted");
    expect(moved.commit).toBe("c3");
  });

  it("lets a person or an agent overrule the checks until the code moves", async () => {
    await verify("h", "OrderService.placeOrder publishes to topic orders.placed.v1.");
    await verifier.recordVerdict("p1", "h", "supported", "human", "v1 is an alias of v2 in the broker");
    expect((await store.getSegments(["h"]))[0]?.verification).toBe("verified");
    expect((await verifier.verifySegments("p1", ["h"]))[0]?.state).toBe("verified");
    const [claim] = (await store.listClaims("p1", ["h"])).filter((c) => c.predicate === "publishes-to");
    await verifier.recordVerdict("p1", claim!.id, "contradicted", "agent");
    expect((await store.getSegments(["h"]))[0]?.verification).toBe("verified"); // the person's segment verdict still wins
  });
});

describe("arrows on diagrams", () => {
  it("become claims that are checked like sentences in pages", async () => {
    const { edgeSentence } = await import("@kg/connectors");
    const idx = await CodeIndex.load(store, "p1");
    const text = [
      edgeSentence("OrderService", "PaymentClient", "calls charge()"),
      edgeSentence("OrderService", "Kafka", "publishes topic orders.placed.v2"),
      edgeSentence("OrderService", "OrdersDb", "owns"),
    ].join("\n");
    const claims = extractClaims({ ...seg("d1", text), kind: "diagram" }, idx);
    expect(claims.filter((c) => c.predicate === "calls").map((c) => c.object)).toContain(sym.pay.symbolKey);
    expect(claims.find((c) => c.predicate === "publishes-to")?.object).toBe("orders.placed.v2");
    // "connects to" makes no relational claim.
    expect(claims.filter((c) => c.predicate !== "exists" && c.text?.includes("OrdersDb"))).toHaveLength(0);
  });
});
