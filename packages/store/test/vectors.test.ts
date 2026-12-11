import { describe, expect, it } from "vitest";
import { FOREVER, now, type Segment, type Source } from "@kg/core";
import { MemoryStore, QdrantVectorStore, collectionName, pointId, qdrantFilter, withVectorStore } from "../src/index.js";

/** A small stand-in for Qdrant's REST API: the calls the adapter makes, with cosine search and keyword filters. */
function fakeQdrant() {
  const collections = new Map<string, { size: number; points: Map<string, { vector: number[]; payload: Record<string, string> }> }>();
  const calls: string[] = [];
  const ok = (result: unknown) => new Response(JSON.stringify({ result, status: "ok" }), { status: 200, headers: { "content-type": "application/json" } });
  const cos = (a: number[], b: number[]) => {
    let d = 0, x = 0, y = 0;
    for (let i = 0; i < a.length; i++) (d += a[i]! * b[i]!), (x += a[i]! ** 2), (y += b[i]! ** 2);
    return d / (Math.sqrt(x) * Math.sqrt(y) || 1);
  };
  type Cond = { key: string; match: { value?: string; any?: string[] } };
  const matches = (p: Record<string, string>, f?: { must: Cond[] }) => (f?.must ?? []).every((c) => (c.match.any ? c.match.any.includes(p[c.key]!) : p[c.key] === c.match.value));
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.headers && (init.headers as Record<string, string>)["api-key"] !== "test-key") return new Response("forbidden", { status: 403 });
    calls.push(`${method} ${url.pathname}`);
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length === 1 && method === "GET") return ok({ collections: [...collections.keys()].map((name) => ({ name })) });
    const c = collections.get(parts[1]!);
    if (parts.length === 2) {
      if (method === "GET") return c ? ok({ config: { params: { vectors: { size: c.size } } } }) : new Response("{}", { status: 404 });
      collections.set(parts[1]!, { size: body.vectors.size, points: new Map() });
      return ok(true);
    }
    if (!c) return new Response("{}", { status: 404 });
    const tail = parts.slice(2).join("/");
    if (tail === "index") return ok(true);
    if (tail === "points" && method === "PUT") {
      for (const p of body.points) {
        if (p.vector.length !== c.size) return new Response("bad size", { status: 400 });
        c.points.set(p.id, { vector: p.vector, payload: p.payload });
      }
      return ok({ status: "completed" });
    }
    if (tail === "points" && method === "POST") return ok((body.ids as string[]).filter((id) => c.points.has(id)).map((id) => ({ id, payload: { segmentId: c.points.get(id)!.payload["segmentId"] } })));
    if (tail === "points/search") {
      return ok([...c.points.values()].filter((p) => matches(p.payload, body.filter)).map((p) => ({ score: cos(body.vector, p.vector), payload: { segmentId: p.payload["segmentId"] } })).sort((a, b) => b.score - a.score).slice(0, body.limit));
    }
    if (tail === "points/delete") {
      for (const [id, p] of c.points) if ((body.points && body.points.includes(id)) || (body.filter && matches(p.payload, body.filter))) c.points.delete(id);
      return ok({ status: "completed" });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch: handler as typeof fetch, collections, calls };
}

const T = "2026-11-01T00:00:00.000Z";
const seg = (id: string, sourceId: string, text: string, extra: Partial<Segment> = {}): Segment => ({
  id, projectId: "p1", sourceId, artifactId: `art_${id}`, kind: "page", modality: "text", text, embedText: text, ordinal: 0, tokenCount: 10, locator: {},
  contentHash: id, authority: 0.5, status: "live", verification: "unverified", validFrom: T, validTo: FOREVER, recordedAt: T, recordEnd: FOREVER, ...extra,
} as Segment);

describe("vector store port", () => {
  it("shapes ids, names and filters for Qdrant", () => {
    expect(pointId("seg_abc")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(pointId("seg_abc")).toBe(pointId("seg_abc"));
    expect(collectionName("kg", "google/embeddinggemma-2", 768)).toBe("kg_google_embeddinggemma_2_768");
    expect(qdrantFilter({ projectId: "p1", kinds: ["page"], repos: ["a", "b"] })).toEqual({
      must: [{ key: "projectId", match: { value: "p1" } }, { key: "kind", match: { value: "page" } }, { key: "repo", match: { any: ["a", "b"] } }],
    });
  });

  it("keeps vectors in Qdrant while the graph decides what is current", async () => {
    const q = fakeQdrant();
    const base = new MemoryStore();
    await base.init();
    const src: Source = { id: "src1", projectId: "p1", kind: "folder", name: "wiki", route: "local", root: {}, schedule: "manual", createdAt: now() };
    const other: Source = { ...src, id: "src2", name: "notes" };
    await base.upsertSource(src);
    await base.upsertSource(other);
    await base.upsertSegments([
      seg("seg_a", "src1", "refunds"),
      seg("seg_b", "src1", "old refunds", { status: "superseded" }),
      seg("seg_c", "src2", "stock"),
      seg("seg_x", "src1", "other project", { projectId: "p2" }),
    ]);
    const store = withVectorStore(base, new QdrantVectorStore({ url: "http://qdrant.test:6333", apiKey: "test-key", fetch: q.fetch }));
    expect(await store.segmentsMissingEmbedding("p1", "m", 3, 10)).toEqual(["seg_a", "seg_b", "seg_c"]);
    await store.setEmbeddings("m", 3, [{ segmentId: "seg_a", vector: [1, 0, 0] }, { segmentId: "seg_b", vector: [0.9, 0.1, 0] }, { segmentId: "seg_c", vector: [0, 1, 0] }, { segmentId: "seg_x", vector: [1, 0, 0] }]);
    await expect(store.setEmbeddings("m", 3, [{ segmentId: "seg_a", vector: [1, 0] }])).rejects.toThrow(/dims/);
    // Nothing went to the graph's own vector index.
    expect(await base.vectorSearch("p1", "m", 3, [1, 0, 0], 5)).toEqual([]);
    expect(q.collections.get("kg_m_3")!.points.size).toBe(4);
    expect(await store.segmentsMissingEmbedding("p1", "m", 3, 10)).toEqual([]);

    const hits = await store.vectorSearch("p1", "m", 3, [1, 0, 0], 5);
    expect(hits.map((h) => h.id)).toEqual(["seg_a", "seg_c"]);
    const history = await store.vectorSearch("p1", "m", 3, [1, 0, 0], 5, { includeHistory: true });
    expect(history.map((h) => h.id)).toEqual(["seg_a", "seg_b", "seg_c"]);
    expect((await store.vectorSearch("p1", "m", 3, [1, 0, 0], 5, { sourceIds: ["src2"] })).map((h) => h.id)).toEqual(["seg_c"]);

    await store.purgeSource("src2");
    expect(q.collections.get("kg_m_3")!.points.has(pointId("seg_c"))).toBe(false);
    await store.deleteProject("p2");
    expect(q.collections.get("kg_m_3")!.points.has(pointId("seg_x"))).toBe(false);
    // Calls other than vectors go to the graph unchanged.
    expect((await store.getSegments(["seg_a"]))[0]!.text).toBe("refunds");
  });

  it("refuses a collection made for another size and says why a call failed", async () => {
    const q = fakeQdrant();
    const port = new QdrantVectorStore({ url: "http://qdrant.test:6333", apiKey: "test-key", fetch: q.fetch });
    await port.upsert("m", 3, [{ segmentId: "s1", vector: [1, 0, 0], payload: { projectId: "p", sourceId: "s", artifactId: "a", kind: "page", modality: "text" } }]);
    const wrongSize = new QdrantVectorStore({ url: "http://qdrant.test:6333", apiKey: "test-key", fetch: q.fetch });
    q.collections.set("kg_m_4", { size: 3, points: new Map() });
    await expect(wrongSize.search("m", 4, [1, 0, 0, 0], 3, { projectId: "p" })).rejects.toThrow(/3 dimensions, expected 4/);
    const noKey = new QdrantVectorStore({ url: "http://qdrant.test:6333", apiKey: "wrong", fetch: q.fetch });
    await expect(noKey.search("m", 3, [1, 0, 0], 3, { projectId: "p" })).rejects.toThrow(/403/);
  });
});
