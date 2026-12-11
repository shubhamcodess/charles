import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { convertText, diagramBlocks, edgeSentence, parseDrawio, parseMermaid, parsePlantUml } from "../src/index.js";

const DRAWIO_MODEL = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
<mxCell id="a" value="OrderService" style="rounded=1;" vertex="1" parent="1"/>
<mxCell id="b" value="&lt;b&gt;PaymentGateway&lt;/b&gt;" style="rounded=1;" vertex="1" parent="1"/>
<mxCell id="k" value="Kafka" style="shape=cylinder;" vertex="1" parent="1"/>
<mxCell id="e1" value="POST /payments" edge="1" source="a" target="b" parent="1"/>
<mxCell id="e2" edge="1" source="a" target="k" parent="1"/>
<mxCell id="l2" value="publishes topic order.created" style="edgeLabel;" vertex="1" parent="e2"/>
<mxCell id="n" value="Retries are handled by the gateway" style="text;html=1;" vertex="1" parent="1"/>
</root></mxGraphModel>`;

describe("diagrams", () => {
  it("reads plain and compressed draw.io files", () => {
    const plain = parseDrawio(`<mxfile><diagram id="p" name="Page">${DRAWIO_MODEL}</diagram></mxfile>`);
    const packed = Buffer.from(deflateRawSync(Buffer.from(encodeURIComponent(DRAWIO_MODEL)))).toString("base64");
    const compressed = parseDrawio(`<mxfile><diagram id="p" name="Page">${packed}</diagram></mxfile>`);
    for (const m of [plain, compressed]) {
      expect(m.nodes.map((n) => n.label)).toEqual(["OrderService", "PaymentGateway", "Kafka"]);
      expect(m.edges).toEqual([
        { from: "a", to: "b", label: "POST /payments" },
        { from: "a", to: "k", label: "publishes topic order.created" },
      ]);
      expect(m.notes).toEqual(["Retries are handled by the gateway"]);
    }
  });

  it("reads PlantUML components and sequences", () => {
    const comp = parsePlantUml(`@startuml
title Checkout
component [Order Service] as orders
database "Orders DB" as db
orders --> db : reads and writes
orders -> PaymentGateway : calls over REST
@enduml`);
    expect(comp.title).toBe("Checkout");
    expect(comp.kind).toBe("component");
    expect(comp.edges).toEqual([
      { from: "orders", to: "db", label: "reads and writes" },
      { from: "orders", to: "PaymentGateway", label: "calls over REST" },
    ]);
    const seq = parsePlantUml(`@startuml
participant Client
participant Api
Api <- Client : GET /orders
@enduml`);
    expect(seq.kind).toBe("sequence");
    expect(seq.edges).toEqual([{ from: "Client", to: "Api", label: "GET /orders" }]);
  });

  it("reads Mermaid flowcharts and sequence diagrams", () => {
    const flow = parseMermaid(`flowchart LR
  A[Order Service] -->|POST /payments| B(Payment Gateway)
  B --> C{Ledger}
  A -- publishes topic order.created --> K[Kafka]`);
    expect(flow.nodes.map((n) => n.label)).toEqual(["Order Service", "Payment Gateway", "Ledger", "Kafka"]);
    expect(flow.edges).toEqual([
      { from: "A", to: "B", label: "POST /payments" },
      { from: "B", to: "C" },
      { from: "A", to: "K", label: "publishes topic order.created" },
    ]);
    const seq = parseMermaid(`sequenceDiagram
  participant C as Client
  C->>Api: GET /orders/{id}
  Api-->>C: 200`);
    expect(seq.kind).toBe("sequence");
    expect(seq.edges.map((e) => e.label)).toEqual(["GET /orders/{id}", "200"]);
  });

  it("writes only arrows that say how they talk as claims", () => {
    expect(edgeSentence("OrderService", "PaymentGateway", "POST /payments")).toBe("OrderService calls PaymentGateway with POST /payments.");
    expect(edgeSentence("OrderService", "Kafka", "publishes topic order.created")).toBe("OrderService publishes to topic order.created on Kafka.");
    expect(edgeSentence("OrderService", "PaymentGateway", "gRPC")).toBe("OrderService calls PaymentGateway (gRPC).");
    expect(edgeSentence("OrderService", "OrdersDb")).toBe("OrderService connects to OrdersDb.");
    expect(edgeSentence("OrderService", "OrdersDb", "owns")).toBe("OrderService connects to OrdersDb (owns).");
  });

  it("turns a diagram file into searchable blocks", () => {
    const out = convertText("docs/checkout.mmd", "flowchart LR\n  A[OrderService] -->|calls| B[PaymentGateway]\n")!;
    expect(out.title).toBeUndefined();
    expect(out.blocks.map((b) => b.headingPath.at(-1))).toEqual(["checkout", "Connections", "Source"]);
    expect(out.blocks[1]!.text).toBe("OrderService calls PaymentGateway (calls).");
    const drawio = convertText("arch.drawio", `<mxfile><diagram>${DRAWIO_MODEL}</diagram></mxfile>`)!;
    expect(drawio.blocks.some((b) => b.text.includes("<mxCell"))).toBe(false);
    expect(diagramBlocks(parseDrawio(DRAWIO_MODEL), "arch")[0]!.text).toBe("Diagram with OrderService, PaymentGateway, Kafka.");
    // A file we cannot parse still keeps its text.
    expect(convertText("empty.puml", "@startuml\n@enduml")!.blocks[0]!.kind).toBe("code");
  });
});
