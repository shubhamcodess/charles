import { describe, expect, it } from "vitest";
import { MemoryStore } from "@kg/store";
import { now, type Segment, FOREVER } from "@kg/core";
import {
  Lexicon, StaticCodeGraph, codeSymbol, scanSource, McpCodeGraph, type ToolCaller,
  parseUnifiedDiff, extractTicketKeys, changeLinks, syncCodeRefs, loadLexicon, lexiconLinks, codeRefId,
} from "../src/index.js";

const entry = (term: string, targetId: string, repo?: string) => ({ term, targetId, targetType: "coderef" as const, kind: "class", repo, weight: 0.9 });

function segment(text: string, extra: Partial<Segment> = {}): Segment {
  const t = now();
  return {
    id: "seg1", projectId: "p1", sourceId: "s1", artifactId: "a1", kind: "section", ordinal: 0, modality: "text", text,
    contentHash: "h", tokenCount: 10, authority: 0.75, status: "active", validFrom: t, validTo: FOREVER, recordedAt: t, recordEnd: FOREVER,
    ...extra,
  } as Segment;
}

describe("lexicon", () => {
  it("matches across case styles on whole tokens only", () => {
    const lex = new Lexicon([entry("OrderService", "cr1")]);
    for (const t of ["the OrderService retries", "see order-service", "order_service logs", "Order Service is slow"]) {
      expect(lex.match(t).map((m) => m.entries[0]!.targetId), t).toEqual(["cr1"]);
    }
    expect(lex.match("OrderServiceImpl handles it")).toEqual([]);
  });

  it("single-word names need an exact, uncommon token", () => {
    const lex = new Lexicon([entry("Ledger", "cr1"), entry("Order", "cr2")]);
    expect(lex.size).toBe(1); // "Order" is a common word
    expect(lex.match("the Ledger class")).toHaveLength(1);
    expect(lex.match("the ledger is full")).toHaveLength(0);
  });

  it("prefers the longest match", () => {
    const lex = new Lexicon([entry("PaymentGateway", "a"), entry("PaymentGatewayClient", "b")]);
    const ms = lex.match("calls PaymentGatewayClient.charge");
    expect(ms.map((m) => m.entries[0]!.targetId)).toEqual(["b"]);
  });
});

describe("source scan", () => {
  it("finds Java classes, nested classes and methods with line ranges", () => {
    const syms = scanSource({
      repo: "orders", path: "src/main/java/com/acme/OrderService.java",
      content: [
        "package com.acme;", "", "public class OrderService {", "  // comment { not a brace", "  public Order place(String id, List<Long> items) {",
        "    if (x) { return null; }", "    return new Order();", "  }", "  static class Retry {", "    void run() { }", "  }", "}",
      ].join("\n"),
    });
    const keys = syms.map((s) => s.symbolKey);
    expect(keys).toContain("orders::class::com.acme.OrderService");
    expect(keys).toContain("orders::method::com.acme.OrderService::place(String,List)");
    expect(keys).toContain("orders::class::com.acme.OrderService.Retry");
    const place = syms.find((s) => s.member === "place")!;
    expect([place.lineStart, place.lineEnd]).toEqual([5, 8]);
    expect(syms.find((s) => s.name === "OrderService")!.lineEnd).toBe(12);
  });

  it("handles Kotlin functions", () => {
    const syms = scanSource({ repo: "r", path: "a/Billing.kt", content: "package x.y\n\nclass Billing {\n  fun charge(amount: Long, currency: String): Receipt {\n    return Receipt()\n  }\n}\n" });
    expect(syms.map((s) => s.symbolKey)).toContain("r::method::x.y.Billing::charge(Long,String)");
  });
});

describe("code graph over MCP", () => {
  it("reads repositories, classes, methods and config keys through query_graph", async () => {
    const calls: string[] = [];
    const caller: ToolCaller = {
      async call(name, args) {
        expect(name).toBe("query_graph");
        const q = String((args as { cypher: string }).cypher);
        calls.push(q);
        if (q.includes("RepositoryNode")) return { rows: [{ jobId: "j1", repoUrl: "https://github.com/acme/orders.git", commit: "abc" }] };
        if (q.includes("ClassNode")) return { rows: [{ jobId: "j1", fqn: "com.acme.OrderService", name: "OrderService", type: "CLASS", ls: 3, le: 40 }] };
        if (q.includes("MethodNode")) return { rows: [{ jobId: "j1", id: "j1::method::com.acme.OrderService::place(String)", fqn: "com.acme.OrderService", name: "place", ls: 5, le: 9 }] };
        if (q.includes("ConfigPropertyNode")) return { rows: [{ jobId: "j1", key: "orders.retry.max", path: "application.yml" }] };
        return { rows: [] };
      },
    };
    const g = new McpCodeGraph(caller);
    expect(await g.repositories()).toEqual([{ repo: "orders", commit: "abc" }]);
    const keys: string[] = [];
    for await (const s of g.symbols()) keys.push(s.symbolKey);
    expect(keys).toEqual(["orders::class::com.acme.OrderService", "orders::method::com.acme.OrderService::place(String)", "orders::config-key::orders.retry.max"]);
    expect(await g.symbolKeyForNode("j1::method::com.acme.OrderService::place(String)")).toBe("orders::method::com.acme.OrderService::place(String)");
    expect(calls.every((q) => q.includes("$jobIds"))).toBe(true);
  });
});

describe("git chain", () => {
  const diff = [
    "diff --git a/src/OrderService.java b/src/OrderService.java", "index 1..2 100644", "--- a/src/OrderService.java", "+++ b/src/OrderService.java",
    "@@ -5,3 +5,4 @@ class OrderService {", "   public Order place(String id) {", "-    return null;", "+    validate(id);", "+    return repo.save(id);", "   }",
    "diff --git a/README.md b/README.md", "new file mode 100644", "--- /dev/null", "+++ b/README.md", "@@ -0,0 +1,2 @@", "+# Orders", "+hi",
  ].join("\n");

  it("parses new-side ranges", () => {
    const files = parseUnifiedDiff(diff);
    expect(files.map((f) => [f.path, f.status, f.ranges])).toEqual([
      ["src/OrderService.java", "modified", [[5, 7]]],
      ["README.md", "added", [[1, 2]]],
    ]);
  });

  it("maps hunks to the innermost method", () => {
    const refs = [
      { id: "c", projectId: "p", symbolKey: "r::class::OrderService", repo: "r", kind: "class" as const, fqn: "OrderService", path: "src/OrderService.java", lineStart: 1, lineEnd: 30, exists: true },
      { id: "m", projectId: "p", symbolKey: "r::method::OrderService::place(String)", repo: "r", kind: "method" as const, fqn: "OrderService", path: "src/OrderService.java", lineStart: 5, lineEnd: 9, exists: true },
    ];
    const links = changeLinks({ projectId: "p", from: "commit1", repo: "r", diff: parseUnifiedDiff(diff), refs, commit: "abc" });
    expect(links.map((l) => [l.type, l.to, l.method])).toEqual([["CHANGES", "m", "git-chain"]]);
  });

  it("extracts only real ticket keys", () => {
    expect(extractTicketKeys("Fix ORD-12 and ORD-12; UTF-8, SHA-256, abc-1, PAY-7.", ["ORD", "PAY"])).toEqual(["ORD-12", "PAY-7"]);
  });
});

describe("linker", () => {
  it("syncs code refs and links segments with confidence and evidence", async () => {
    const store = new MemoryStore();
    const graph = new StaticCodeGraph([
      codeSymbol({ repo: "orders", kind: "class", fqn: "com.acme.OrderService", name: "OrderService" }),
      codeSymbol({ repo: "billing", kind: "class", fqn: "com.acme.billing.InvoiceBuilder", name: "InvoiceBuilder" }),
      codeSymbol({ repo: "legacy", kind: "class", fqn: "com.old.InvoiceBuilder", name: "InvoiceBuilder" }),
    ]);
    const r = await syncCodeRefs(store, "p1", graph);
    expect(r.added).toBe(3);
    const lex = await loadLexicon(store, "p1");
    const links = lexiconLinks(segment("OrderService calls InvoiceBuilder", { repo: "billing" }), lex);
    const byTo = new Map(links.map((l) => [l.to, l]));
    expect(byTo.get(codeRefId("p1", "orders::class::com.acme.OrderService"))?.confidence).toBe(0.9);
    // The segment's repo breaks the tie for the ambiguous name.
    expect(byTo.has(codeRefId("p1", "billing::class::com.acme.billing.InvoiceBuilder"))).toBe(true);
    expect(byTo.has(codeRefId("p1", "legacy::class::com.old.InvoiceBuilder"))).toBe(false);
    expect(links.every((l) => l.type === "MENTIONS" && l.method === "lexicon" && l.evidence)).toBe(true);

    // A symbol that disappears is kept but marked gone.
    const r2 = await syncCodeRefs(store, "p1", new StaticCodeGraph([codeSymbol({ repo: "orders", kind: "class", fqn: "com.acme.OrderService", name: "OrderService" })]));
    expect(r2.removed).toBe(2);
    expect(r2.changedTerms).toContain("InvoiceBuilder");
    expect((await store.listCodeRefs("p1")).filter((c) => !c.exists)).toHaveLength(2);
  });
});
