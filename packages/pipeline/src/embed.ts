import type { Embedder } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";

/** Embed every segment of a project that has no vector for this model yet, in batches. */
export async function embedPending(store: KnowledgeStore, embedder: Embedder, projectId: string, opts: { batch?: number; max?: number; signal?: AbortSignal } = {}): Promise<number> {
  const batch = opts.batch ?? 64;
  let done = 0;
  for (;;) {
    if (opts.signal?.aborted) break;
    const ids = await store.segmentsMissingEmbedding(projectId, embedder.model, embedder.dimensions, batch);
    if (ids.length === 0) break;
    const segs = await store.getSegments(ids);
    const vectors = await embedder.embed(segs.map((s) => ({ text: s.embedText })), "document");
    await store.setEmbeddings(embedder.model, embedder.dimensions, segs.map((s, i) => ({ segmentId: s.id, vector: vectors[i]! })));
    done += segs.length;
    if (opts.max && done >= opts.max) break;
  }
  return done;
}
