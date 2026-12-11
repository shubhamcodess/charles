import { createHash } from "node:crypto";
import type { ScoredId } from "./port.js";
import type { VectorPoint, VectorQuery, VectorStorePort } from "./vectors.js";

export interface QdrantOptions {
  url: string;
  /** Sent as the api-key header. Comes from the environment, never from a caller. */
  apiKey?: string;
  /** Collection name prefix; one collection per embedding model and size. */
  prefix?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Qdrant point ids are unsigned integers or UUIDs: a UUID shaped from the segment id's hash. */
export function pointId(segmentId: string): string {
  const h = createHash("sha256").update(segmentId).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function collectionName(prefix: string, model: string, dimensions: number): string {
  return `${prefix}_${model.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")}_${dimensions}`;
}

type Condition = { key: string; match: { value: string } | { any: string[] } };

export function qdrantFilter(q: VectorQuery): { must: Condition[] } {
  const must: Condition[] = [{ key: "projectId", match: { value: q.projectId } }];
  const any = (key: string, values?: string[]) => {
    if (values?.length) must.push({ key, match: values.length === 1 ? { value: values[0]! } : { any: values } });
  };
  any("kind", q.kinds);
  any("modality", q.modalities);
  any("repo", q.repos);
  any("sourceId", q.sourceIds);
  any("artifactId", q.artifactIds);
  return { must };
}

const PAYLOAD_INDEXES = ["projectId", "sourceId", "artifactId", "kind", "modality", "repo", "segmentId"];

/** Vector store port over Qdrant's REST API. */
export class QdrantVectorStore implements VectorStorePort {
  readonly name = "qdrant";
  private readonly ready = new Map<string, Promise<void>>();
  private readonly http: typeof fetch;
  private readonly prefix: string;

  constructor(private readonly o: QdrantOptions) {
    this.http = o.fetch ?? fetch;
    this.prefix = o.prefix ?? "kg";
  }

  private async call<T>(method: string, path: string, body?: unknown, allow404 = false): Promise<T | undefined> {
    const res = await this.http(`${this.o.url.replace(/\/$/, "")}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(this.o.apiKey ? { "api-key": this.o.apiKey } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 30_000),
    });
    if (res.status === 404 && allow404) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`qdrant ${method} ${path.split("?")[0]} failed: ${res.status} ${text.slice(0, 200)}`);
    }
    return ((await res.json()) as { result: T }).result;
  }

  private collection(model: string, dimensions: number): Promise<string> {
    const name = collectionName(this.prefix, model, dimensions);
    let p = this.ready.get(name);
    if (!p) {
      p = (async () => {
        const info = await this.call<{ config?: { params?: { vectors?: { size?: number } } } }>("GET", `/collections/${name}`, undefined, true);
        if (info) {
          const size = info.config?.params?.vectors?.size;
          if (size !== undefined && size !== dimensions) throw new Error(`qdrant collection ${name} has ${size} dimensions, expected ${dimensions}`);
          return;
        }
        await this.call("PUT", `/collections/${name}`, { vectors: { size: dimensions, distance: "Cosine" } });
        for (const field of PAYLOAD_INDEXES) await this.call("PUT", `/collections/${name}/index?wait=true`, { field_name: field, field_schema: "keyword" });
      })();
      p.catch(() => this.ready.delete(name));
      this.ready.set(name, p);
    }
    return p.then(() => name);
  }

  async upsert(model: string, dimensions: number, points: VectorPoint[]): Promise<void> {
    const name = await this.collection(model, dimensions);
    for (let i = 0; i < points.length; i += 256) {
      const batch = points.slice(i, i + 256).map((p) => ({ id: pointId(p.segmentId), vector: p.vector, payload: { segmentId: p.segmentId, ...p.payload } }));
      await this.call("PUT", `/collections/${name}/points?wait=true`, { points: batch });
    }
  }

  async search(model: string, dimensions: number, vector: number[], k: number, q: VectorQuery): Promise<ScoredId[]> {
    const name = await this.collection(model, dimensions);
    const hits = (await this.call<Array<{ score: number; payload?: { segmentId?: string } }>>("POST", `/collections/${name}/points/search`, { vector, limit: k, filter: qdrantFilter(q), with_payload: ["segmentId"], with_vector: false })) ?? [];
    return hits.filter((h) => h.payload?.segmentId).map((h) => ({ id: h.payload!.segmentId!, score: h.score }));
  }

  async existing(model: string, dimensions: number, segmentIds: string[]): Promise<Set<string>> {
    if (!segmentIds.length) return new Set();
    const name = await this.collection(model, dimensions);
    const out = new Set<string>();
    for (let i = 0; i < segmentIds.length; i += 1000) {
      const got = (await this.call<Array<{ payload?: { segmentId?: string } }>>("POST", `/collections/${name}/points`, { ids: segmentIds.slice(i, i + 1000).map(pointId), with_payload: ["segmentId"], with_vector: false })) ?? [];
      for (const g of got) if (g.payload?.segmentId) out.add(g.payload.segmentId);
    }
    return out;
  }

  private async collections(): Promise<string[]> {
    const r = await this.call<{ collections: Array<{ name: string }> }>("GET", "/collections");
    return (r?.collections ?? []).map((c) => c.name).filter((n) => n.startsWith(`${this.prefix}_`));
  }

  async deleteSegments(segmentIds: string[]): Promise<void> {
    if (!segmentIds.length) return;
    for (const name of await this.collections()) {
      for (let i = 0; i < segmentIds.length; i += 1000) await this.call("POST", `/collections/${name}/points/delete?wait=true`, { points: segmentIds.slice(i, i + 1000).map(pointId) });
    }
  }

  async deleteProject(projectId: string): Promise<void> {
    for (const name of await this.collections()) await this.call("POST", `/collections/${name}/points/delete?wait=true`, { filter: qdrantFilter({ projectId }) });
  }
}
