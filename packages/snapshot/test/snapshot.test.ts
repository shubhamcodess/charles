import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { now, type Segment } from "@kg/core";
import { MemoryStore } from "@kg/store";
import { exportSnapshot, importSnapshot } from "../src/index.js";

const FOREVER = "9999-12-31T23:59:59.999Z";
const seg = (id: string, blob?: string): Segment => ({
  id, projectId: "p1", sourceId: "s1", artifactId: "a1", kind: "page", ordinal: 0, modality: blob ? "image" : "text", text: `text ${id}`, embedText: `text ${id}`,
  locator: {}, contentHash: id, tokenCount: 3, authority: 0.7, status: "current", verification: "unverified",
  validFrom: now(), validTo: FOREVER, recordedAt: now(), recordEnd: FOREVER, ...(blob ? { blob } : {}),
});

async function seeded() {
  const store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o", name: "Org", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o", name: "Shop", createdAt: now(), codeGraph: { url: "http://localhost:9/mcp", credentialId: "cred_graph" } });
  await store.putCredential({ id: "cred_src", kind: "token", ciphertext: "secret-ciphertext", createdAt: now() } as never);
  await store.upsertSource({ id: "s1", projectId: "p1", kind: "confluence", name: "wiki", route: "rest-token", root: {}, schedule: "manual", createdAt: now(), cursor: "page-42", credentialId: "cred_src" });
  await store.upsertArtifact({ id: "a1", projectId: "p1", sourceId: "s1", externalId: "x", kind: "page", title: "Page", contentHash: "h", authority: 0.7, createdAt: now(), updatedAt: now(), recordedAt: now() } as never);
  await store.upsertSegments([seg("seg_1"), seg("seg_2"), seg("seg_3", "blobs/sha256/ab/abc.png")]);
  await store.setEmbeddings("hash-64", 2, [{ segmentId: "seg_1", vector: [1, 0] }, { segmentId: "seg_2", vector: [0, 1] }, { segmentId: "seg_3", vector: [1, 1] }]);
  await store.upsertDecision({ id: "dec_1", projectId: "p1", statement: "Use Kafka", scope: [], status: "accepted", decidedAt: now(), validFrom: now(), validTo: FOREVER, recordedAt: now(), recordEnd: FOREVER, authority: 0.8, origin: "document", evidence: [], confidence: 0.9 } as never);
  return store;
}

describe("snapshots", () => {
  it("exports without secrets and imports into a fresh store with the same model", async () => {
    const store = await seeded();
    const data = await mkdtemp(join(tmpdir(), "kg-data-"));
    await mkdir(join(data, "blobs/sha256/ab"), { recursive: true });
    await writeFile(join(data, "blobs/sha256/ab/abc.png"), "png-bytes");
    const dir = join(await mkdtemp(join(tmpdir(), "kg-snap-")), "out");
    const m = await exportSnapshot(store, "p1", dir, { blobRoot: data });
    expect(m.counts).toMatchObject({ project: 1, source: 1, artifact: 1, segment: 3, decision: 1 });
    expect(m.embeddings).toEqual([{ model: "hash-64", dimensions: 2, count: 3, file: "embeddings/0.jsonl.gz" }]);
    expect(m.blobs).toBe(1);
    expect(m.codeGraphUrl).toBe("http://localhost:9/mcp");
    const raw = gunzipSync(await readFile(join(dir, "records.jsonl.gz"))).toString();
    expect(raw).not.toMatch(/cred_|credentialId|secret-ciphertext/);
    expect(raw).toContain("page-42"); // cursors stay, so the importer syncs only the diffs

    const fresh = new MemoryStore();
    await fresh.init();
    const target = await mkdtemp(join(tmpdir(), "kg-data2-"));
    const r = await importSnapshot(fresh, dir, { embedding: { model: "hash-64", dimensions: 2 }, blobRoot: target });
    expect(r).toMatchObject({ project: "p1", embeddings: { imported: 3, dropped: 0 }, needEmbedding: 0, blobs: 1 });
    expect(await fresh.countSegments("p1")).toBe(3);
    expect((await fresh.getProject("p1"))?.codeGraph).toBeUndefined();
    expect((await fresh.listSources("p1"))[0]).toMatchObject({ cursor: "page-42" });
    expect((await fresh.listSources("p1"))[0]?.credentialId).toBeUndefined();
    expect(await readFile(join(target, "blobs/sha256/ab/abc.png"), "utf8")).toBe("png-bytes");
    const hits = await fresh.vectorSearch("p1", "hash-64", 2, [1, 0], 1);
    expect(hits[0]?.id).toBe("seg_1");

    await expect(importSnapshot(fresh, dir)).rejects.toThrow(/already exists/);
    expect((await importSnapshot(fresh, dir, { replace: true, embedding: { model: "hash-64", dimensions: 2 } })).records).toBe(r.records);
  });

  it("drops vectors from another model and reports what needs embedding again", async () => {
    const store = await seeded();
    const dir = join(await mkdtemp(join(tmpdir(), "kg-snap-")), "out");
    await exportSnapshot(store, "p1", dir);
    const fresh = new MemoryStore();
    await fresh.init();
    const r = await importSnapshot(fresh, dir, { embedding: { model: "real-1024", dimensions: 1024 }, organizationId: "team" });
    expect(r.embeddings).toEqual({ imported: 0, dropped: 3, droppedModels: ["hash-64 (2)"] });
    expect(r.needEmbedding).toBe(3);
    expect((await fresh.getProject("p1"))?.organizationId).toBe("team");
    expect((await fresh.listOrganizations()).map((o) => o.id)).toContain("team");
  });

  it("refuses a non-empty folder and a path outside the data folder", async () => {
    const store = await seeded();
    const dir = await mkdtemp(join(tmpdir(), "kg-snap-"));
    await writeFile(join(dir, "x"), "x");
    await expect(exportSnapshot(store, "p1", dir)).rejects.toThrow(/not empty/);
    await store.upsertSegments([seg("seg_4", "../../etc/passwd")]);
    const out = join(dir, "out");
    const data = await mkdtemp(join(tmpdir(), "kg-data-"));
    expect((await exportSnapshot(store, "p1", out, { blobRoot: data })).blobs).toBe(0);
  });
});
