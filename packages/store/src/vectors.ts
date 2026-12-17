import { FOREVER, type Segment } from "@kg/core";
import { segmentMatches } from "./filters.js";
import type { KnowledgeStore, ScoredId, SegmentFilter } from "./port.js";

/**
 * Where vectors live. By default the knowledge store keeps them next to the graph (Neo4j's vector
 * index), which is right up to a few million segments on a laptop. Past that, a dedicated vector
 * database takes over through this port; the graph keeps everything else, and the bitemporal filter
 * (current, as of a date, history) is still applied against the graph after the vector search.
 */
export interface VectorPoint {
  segmentId: string;
  vector: number[];
  /** Fields the vector database can filter on before ranking. */
  payload: VectorPayload;
}

export interface VectorPayload {
  projectId: string;
  sourceId: string;
  artifactId: string;
  kind: string;
  modality: string;
  repo?: string;
}

export interface VectorQuery {
  projectId: string;
  kinds?: string[];
  modalities?: string[];
  repos?: string[];
  sourceIds?: string[];
  artifactIds?: string[];
}

export interface VectorStorePort {
  readonly name: string;
  upsert(model: string, dimensions: number, points: VectorPoint[]): Promise<void>;
  search(model: string, dimensions: number, vector: number[], k: number, q: VectorQuery): Promise<ScoredId[]>;
  /** Which of these segments already have a vector for this model. */
  existing(model: string, dimensions: number, segmentIds: string[]): Promise<Set<string>>;
  deleteSegments(segmentIds: string[]): Promise<void>;
  deleteProject(projectId: string): Promise<void>;
}

const payloadOf = (s: Segment): VectorPayload => ({ projectId: s.projectId, sourceId: s.sourceId, artifactId: s.artifactId, kind: s.kind, modality: s.modality, ...(s.repo ? { repo: s.repo } : {}) });

/** Over-fetch from the vector database so the graph-side filter still leaves k results. */
const OVERFETCH = 3;

/**
 * A knowledge store whose vectors live in `port`. Every other call goes to `base` unchanged.
 * Embeddings written before the switch stay in the base store and are not searched; embedding
 * runs fill the vector database for whatever it lacks. Snapshots carry no vectors from it, so an
 * import embeds again.
 */
export function withVectorStore(base: KnowledgeStore, port: VectorStorePort): KnowledgeStore {
  const overrides: Partial<KnowledgeStore> = {
    async publishRevision({ embeddings, ...revision }) {
      if (embeddings?.records.length) {
        const segments = new Map(revision.segments.map(segment => [segment.id, segment]));
        const points = embeddings.records.map(record => {
          const segment = segments.get(record.segmentId);
          if (!segment || record.vector.length !== embeddings.dimensions) throw new Error("Invalid revision vector");
          return { ...record, payload: payloadOf(segment) };
        });
        await port.upsert(embeddings.model, embeddings.dimensions, points);
      }
      return base.publishRevision(revision);
    },
    async setEmbeddings(model, dimensions, records) {
      const segs = new Map((await base.getSegments(records.map((r) => r.segmentId))).map((s) => [s.id, s]));
      const points: VectorPoint[] = [];
      for (const r of records) {
        if (r.vector.length !== dimensions) throw new Error(`vector has ${r.vector.length} dims, expected ${dimensions}`);
        const s = segs.get(r.segmentId);
        if (s) points.push({ segmentId: s.id, vector: r.vector, payload: payloadOf(s) });
      }
      if (points.length) await port.upsert(model, dimensions, points);
    },

    async segmentsMissingEmbedding(projectId, model, dimensions, limit) {
      const out: string[] = [];
      const page = 2000;
      for (let offset = 0; out.length < limit; offset += page) {
        // Same as the graph's own rule: every segment not yet retracted, superseded ones included.
        const all = await base.listSegments(projectId, { includeHistory: true, limit: page, offset });
        if (!all.length) break;
        const segs = all.filter((s) => s.recordEnd === FOREVER);
        const have = await port.existing(model, dimensions, segs.map((s) => s.id));
        for (const s of segs) if (!have.has(s.id) && out.length < limit) out.push(s.id);
        if (all.length < page) break;
      }
      return out;
    },

    async vectorSearch(projectId, model, dimensions, vector, k, filter?: SegmentFilter) {
      const q: VectorQuery = {
        projectId,
        ...(filter?.kinds?.length ? { kinds: filter.kinds } : {}),
        ...(filter?.modalities?.length ? { modalities: filter.modalities } : {}),
        ...(filter?.repos?.length ? { repos: filter.repos } : {}),
        ...(filter?.sourceIds?.length ? { sourceIds: filter.sourceIds } : {}),
        ...(filter?.artifactIds?.length ? { artifactIds: filter.artifactIds } : {}),
      };
      const hits = await port.search(model, dimensions, vector, k * OVERFETCH, q);
      const segs = new Map((await base.getSegments(hits.map((h) => h.id))).map((s) => [s.id, s]));
      // The graph decides what is current: superseded, retracted and removed content drops out here.
      return hits.filter((h) => {
        const s = segs.get(h.id);
        return !!s && s.projectId === projectId && segmentMatches(s, filter);
      }).slice(0, k);
    },

    async purgeSource(id) {
      const src = await base.getSource(id);
      const ids = src ? (await base.listSegments(src.projectId, { sourceIds: [id], includeHistory: true, limit: 10_000_000 })).map((s) => s.id) : [];
      const r = await base.purgeSource(id);
      if (ids.length) await port.deleteSegments(ids);
      return r;
    },

    async deleteProject(projectId) {
      await base.deleteProject(projectId);
      await port.deleteProject(projectId);
    },
  };
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in overrides) return overrides[prop as keyof KnowledgeStore];
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
