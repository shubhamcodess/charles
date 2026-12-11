import { describe, expect, it } from "vitest";
import {
  FOREVER,
  formatSymbolKey,
  normalizeName,
  parentSymbolKey,
  parseSymbolKey,
  splitIdentifier,
  stableId,
  symbolKeyFromNodeId,
  tokenize,
  visibleAt,
} from "../src/index.js";

describe("symbol keys", () => {
  it("drops the scan job prefix and adds the repo", () => {
    const id = "job42::method::com.acme.order.OrderService::place(java.lang.String,int)";
    expect(symbolKeyFromNodeId(id, "order-service")).toBe(
      "order-service::method::com.acme.order.OrderService::place(java.lang.String,int)",
    );
  });
  it("round-trips through parse and format", () => {
    const key = "order-service::method::com.acme.OrderService::place(java.lang.String)";
    const parsed = parseSymbolKey(key);
    expect(parsed).toMatchObject({ repo: "order-service", member: "place", params: "java.lang.String" });
    expect(formatSymbolKey(parsed)).toBe(key);
    expect(parentSymbolKey(key)).toBe("order-service::class::com.acme.OrderService");
  });
  it("leaves an existing symbol key alone", () => {
    expect(symbolKeyFromNodeId("repo::class::a.B", "repo")).toBe("repo::class::a.B");
  });
});

describe("text", () => {
  it("splits identifiers in every case style", () => {
    expect(splitIdentifier("OrderServiceImpl")).toEqual(["order", "service", "impl"]);
    expect(splitIdentifier("order-service_v2")).toEqual(["order", "service", "v2"]);
    expect(splitIdentifier("HTTPClient")).toEqual(["http", "client"]);
    expect(normalizeName("order_service")).toBe(normalizeName("OrderService"));
  });
  it("tokenizes identifiers into words and keeps the whole token", () => {
    const t = tokenize("Why does PaymentGateway retry?");
    expect(t).toContain("paymentgateway");
    expect(t).toContain("payment");
    expect(t).not.toContain("why");
  });
});

describe("time", () => {
  it("applies both clocks", () => {
    const fact = { validFrom: "2025-01-01T00:00:00.000Z", validTo: "2025-06-01T00:00:00.000Z", recordedAt: "2025-02-01T00:00:00.000Z", recordEnd: FOREVER };
    expect(visibleAt(fact, "2025-03-01T00:00:00.000Z")).toBe(true);
    expect(visibleAt(fact, "2025-01-15T00:00:00.000Z")).toBe(false); // valid but not yet known
    expect(visibleAt(fact, "2025-07-01T00:00:00.000Z")).toBe(false);
    expect(visibleAt(fact)).toBe(false); // no longer valid now
  });
  it("makes stable ids", () => {
    expect(stableId("seg", "a", 1)).toBe(stableId("seg", "a", 1));
    expect(stableId("seg", "a", 1)).not.toBe(stableId("seg", "a", 2));
  });
});
