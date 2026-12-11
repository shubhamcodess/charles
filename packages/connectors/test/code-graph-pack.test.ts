import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import neo4j, { type Driver } from "neo4j-driver";
import { CODE_RELATIONS, McpCodeGraph, type ToolCaller } from "@kg/linking";
import { loadPacks } from "../src/index.js";

// The relation queries in packs/code-graph.yaml, checked against the code graph's rules and,
// when a Neo4j is reachable, run on a small graph written the way the code graph writes one (D-084).
const packsDir = join(fileURLToPath(new URL(".", import.meta.url)), "../../../packs");

// The code graph's query_graph refuses these (its ReadOnlyCypherService).
const FORBIDDEN = /\b(CALL|LOAD|apoc|dbms|db\.|McpApiKey|GitCredential|Organization|Project|RepositoryCatalog|ParsingJob|FileRegistry|keyHash|secretEncrypted)\b/i;
const MAX_ROWS = 200;

describe("code-graph pack", () => {
  it("has a query for every relation the ledger checks, each one the code graph would accept", async () => {
    const relations = (await loadPacks(packsDir)).codeGraphRelations();
    expect(Object.keys(relations).sort()).toEqual([...CODE_RELATIONS].sort());
    for (const [name, q] of Object.entries(relations)) {
      expect(q, name).toContain("$jobIds");
      expect(q, name).toContain("$nodeIds");
      expect(FORBIDDEN.test(q), name).toBe(false);
      expect(/\bAS (id|name)\b/.test(q), name).toBe(true);
      expect(/\b(CREATE|MERGE|SET|DELETE|REMOVE)\b/i.test(q), name).toBe(false);
    }
  });
});

const uri = process.env.KG_TEST_NEO4J_URI;

describe.runIf(!!uri)("code-graph pack on a graph shaped like the code graph's", () => {
  const job = `kgtest-${Date.now().toString(36)}`;
  const other = `${job}-other`;
  let driver: Driver;
  let graph: McpCodeGraph;

  // Same node ids, labels, properties and edge types as the code graph's writer.
  const cls = (j: string, fqn: string) => `${j}::class::${fqn}`;
  const mth = (j: string, fqn: string, sig: string) => `${j}::method::${fqn}::${sig}`;

  async function write(cypher: string, params: Record<string, unknown> = {}) {
    const s = driver.session();
    try {
      await s.run(cypher, params);
    } finally {
      await s.close();
    }
  }

  async function seed(j: string, repoUrl: string) {
    const nodes: [string, string, Record<string, unknown>][] = [
      ["RepositoryNode", `${j}::repo`, { repoUrl, commitHash: "c9" }],
      ["ClassNode", cls(j, "com.shop.OrderService"), { fullyQualifiedName: "com.shop.OrderService", className: "OrderService" }],
      ["MethodNode", mth(j, "com.shop.OrderService", "placeOrder(String)"), { methodName: "placeOrder" }],
      ["MethodNode", mth(j, "com.shop.OrderService", "audit()"), { methodName: "audit" }],
      ["MethodNode", mth(j, "com.shop.OrderService", "onPayment(PaymentEvent)"), { methodName: "onPayment" }],
      ["FieldNode", `${j}::field::com.shop.OrderService::timeout`, { fieldName: "timeout" }],
      ["AnnotationUsageNode", `${j}::ann::com.shop.OrderService::timeout::Value`, { annotationName: "Value", annotationText: '@Value("${orders.timeout}")' }],
      ["ClassNode", cls(j, "com.shop.PaymentClient"), { fullyQualifiedName: "com.shop.PaymentClient", className: "PaymentClient" }],
      ["MethodNode", mth(j, "com.shop.PaymentClient", "charge(String)"), { methodName: "charge" }],
      ["ClassNode", cls(j, "com.shop.OrderController"), { fullyQualifiedName: "com.shop.OrderController", className: "OrderController" }],
      ["MethodNode", mth(j, "com.shop.OrderController", "get(String)"), { methodName: "get" }],
      ["ConfigPropertyNode", `${j}::config::application.yml::0::orders.retry.max-attempts`, { propertyKey: "orders.retry.max-attempts" }],
      ["ConfigPropertyNode", `${j}::config::application.yml::0::orders.timeout`, { propertyKey: "orders.timeout" }],
      ["TopicNode", `${j}::topic::kafka::orders.placed.v2`, { name: "orders.placed.v2", broker: "kafka" }],
      ["TopicNode", `${j}::topic::kafka::payments.settled`, { name: "payments.settled", broker: "kafka" }],
      ["EntryPointNode", `${j}::entry::HTTP::get::GET /orders/{id}`, { kind: "HTTP", name: "GET /orders/{id}", verb: "GET", path: "/orders/{id}" }],
      ["EntryPointNode", `${j}::entry::MESSAGE::onPayment::payments.settled`, { kind: "MESSAGE", name: "payments.settled" }],
    ];
    for (const [label, id, props] of nodes) {
      await write(`MERGE (n:CodeNode:${label} {nodeId: $id}) SET n += $props, n.jobId = $j`, { id, props, j });
    }
    const ep = (k: string) => nodes.find(([l, id]) => l === "EntryPointNode" && id.includes(`::${k}::`))![1];
    const edges: [string, string, string][] = [
      [cls(j, "com.shop.OrderService"), mth(j, "com.shop.OrderService", "placeOrder(String)"), "HAS_METHOD"],
      [cls(j, "com.shop.OrderService"), mth(j, "com.shop.OrderService", "audit()"), "HAS_METHOD"],
      [cls(j, "com.shop.OrderService"), mth(j, "com.shop.OrderService", "onPayment(PaymentEvent)"), "HAS_METHOD"],
      [cls(j, "com.shop.PaymentClient"), mth(j, "com.shop.PaymentClient", "charge(String)"), "HAS_METHOD"],
      [cls(j, "com.shop.OrderController"), mth(j, "com.shop.OrderController", "get(String)"), "HAS_METHOD"],
      [mth(j, "com.shop.OrderService", "placeOrder(String)"), mth(j, "com.shop.PaymentClient", "charge(String)"), "CALLS"],
      [mth(j, "com.shop.OrderService", "placeOrder(String)"), mth(j, "com.shop.OrderService", "audit()"), "CALLS"],
      [mth(j, "com.shop.OrderService", "placeOrder(String)"), `${j}::config::application.yml::0::orders.retry.max-attempts`, "READS_CONFIG"],
      [cls(j, "com.shop.OrderService"), `${j}::field::com.shop.OrderService::timeout`, "HAS_FIELD"],
      [`${j}::field::com.shop.OrderService::timeout`, `${j}::ann::com.shop.OrderService::timeout::Value`, "HAS_ANNOTATION"],
      [`${j}::ann::com.shop.OrderService::timeout::Value`, `${j}::config::application.yml::0::orders.timeout`, "REFERENCES_CONFIG"],
      [mth(j, "com.shop.OrderService", "placeOrder(String)"), `${j}::topic::kafka::orders.placed.v2`, "PUBLISHES_TO"],
      [mth(j, "com.shop.OrderService", "onPayment(PaymentEvent)"), `${j}::topic::kafka::payments.settled`, "CONSUMES_FROM"],
      [ep("HTTP"), mth(j, "com.shop.OrderController", "get(String)"), "ENTRY_POINT"],
      [cls(j, "com.shop.OrderController"), ep("HTTP"), "HAS_ENTRY_POINT"],
      [ep("MESSAGE"), mth(j, "com.shop.OrderService", "onPayment(PaymentEvent)"), "ENTRY_POINT"],
      [cls(j, "com.shop.OrderService"), ep("MESSAGE"), "HAS_ENTRY_POINT"],
    ];
    for (const [from, to, type] of edges) {
      await write(`MATCH (a:CodeNode {nodeId: $from}), (b:CodeNode {nodeId: $to}) MERGE (a)-[r:${type}]->(b) SET r.jobId = $j`, { from, to, j });
    }
  }

  beforeAll(async () => {
    driver = neo4j.driver(uri!, neo4j.auth.basic(process.env.KG_TEST_NEO4J_USER ?? "neo4j", process.env.KG_TEST_NEO4J_PASSWORD ?? "testpassword"));
    await seed(job, "https://github.com/acme/shop.git");
    // Another project's scan of the same repo, which must never show up.
    await seed(other, "https://github.com/acme/shop.git");
    await write(`MERGE (t:CodeNode:TopicNode {nodeId: $id}) SET t.jobId = $j, t.name = 'leaked.topic'
      WITH t MATCH (m:CodeNode {nodeId: $m}) MERGE (m)-[:PUBLISHES_TO]->(t)`, { id: `${other}::topic::kafka::leaked.topic`, j: other, m: mth(other, "com.shop.OrderService", "placeOrder(String)") });

    // query_graph as the code graph runs it: $jobIds required, nothing forbidden, READ session, 200 rows.
    const caller: ToolCaller = {
      async call(tool, args) {
        expect(tool).toBe("query_graph");
        const { cypher, params } = args as { cypher: string; params?: Record<string, unknown> };
        if (!cypher.includes("$jobIds")) throw new Error("Scope the query: filter nodes with `n.jobId IN $jobIds`.");
        if (FORBIDDEN.test(cypher)) throw new Error("Procedures and operational labels are not allowed in query_graph.");
        const s = driver.session({ defaultAccessMode: neo4j.session.READ });
        try {
          const p = { ...params, jobIds: [job] } as Record<string, unknown>;
          if (typeof p.skip === "number") p.skip = neo4j.int(p.skip);
          const r = await s.executeRead((tx) => tx.run(cypher, p));
          const rows = r.records.slice(0, MAX_ROWS).map((rec) => Object.fromEntries(rec.keys.map((k) => [k, rec.get(k)])));
          return { rows, truncated: r.records.length > MAX_ROWS };
        } finally {
          await s.close();
        }
      },
    } as ToolCaller;
    graph = new McpCodeGraph(caller, (await loadPacks(packsDir)).codeGraphRelations() as never);
  });

  afterAll(async () => {
    await write("MATCH (n:CodeNode) WHERE n.jobId IN [$a, $b] DETACH DELETE n", { a: job, b: other });
    await driver.close();
  });

  const svc = "shop::class::com.shop.OrderService";
  const place = "shop::method::com.shop.OrderService::placeOrder(String)";
  const ctl = "shop::class::com.shop.OrderController";

  it("calls: from a class through its methods, and from a method", async () => {
    const want = ["shop::method::com.shop.OrderService::audit()", "shop::method::com.shop.PaymentClient::charge(String)"];
    expect((await graph.related([svc], "calls")).sort()).toEqual(want);
    expect((await graph.related([place], "calls")).sort()).toEqual(want);
  });

  it("reads-config: reads found in code and @Value fields", async () => {
    expect((await graph.related([svc], "reads-config")).sort()).toEqual(["orders.retry.max-attempts", "orders.timeout"]);
    expect(await graph.related([place], "reads-config")).toEqual(["orders.retry.max-attempts"]);
  });

  it("publishes-to and consumes-from: topics, scoped to this project's scan", async () => {
    expect(await graph.related([svc], "publishes-to")).toEqual(["orders.placed.v2"]);
    expect(await graph.related([place], "publishes-to")).toEqual(["orders.placed.v2"]);
    expect(await graph.related([svc], "consumes-from")).toEqual(["payments.settled"]);
  });

  it("exposes-route: HTTP entry points only, from the class or the handler method", async () => {
    expect(await graph.related([ctl], "exposes-route")).toEqual(["GET /orders/{id}"]);
    expect(await graph.related(["shop::method::com.shop.OrderController::get(String)"], "exposes-route")).toEqual(["GET /orders/{id}"]);
    expect(await graph.related([svc], "exposes-route")).toEqual([]);
  });
});
