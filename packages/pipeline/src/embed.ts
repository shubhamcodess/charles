import type { EmbedInput, Embedder } from "@kg/inference";
import type { Segment } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import { blobPath } from "./media.js";

export async function prepareEmbeddings(embedder: Embedder, segments: Segment[], opts: { signal?: AbortSignal; dataDir?: string }) {
  const inputs: EmbedInput[] = segments.map(segment => {
    const text = segment.embedText;
    if (!opts.dataDir || !segment.blob || (segment.modality !== "image" && segment.modality !== "frame")) return { text };
    try {
      return { text, imagePath: blobPath(opts.dataDir, segment.blob) };
    } catch {
      return { text };
    }
  });
  opts.signal?.throwIfAborted();
  const vectors = await embedder.embed(inputs, "document");
  opts.signal?.throwIfAborted();
  if (vectors.length !== segments.length || vectors.some(vector => vector.length !== embedder.dimensions || !vector.every(Number.isFinite))) {
    throw new Error("Invalid document embedding batch");
  }
  return segments.map((segment, index) => ({ segmentId: segment.id, vector: vectors[index]! }));
}

/**
 * Embed every segment of a project that has no vector for this model yet, in batches. With
 * `dataDir`, pictures (images and video frames) are passed to the embedder with their text, for
 * models that embed both into one space; text-only models ignore the picture.
 */
export async function embedPending(store: KnowledgeStore, embedder: Embedder, projectId: string, opts: { batch?: number; max?: number; signal?: AbortSignal; dataDir?: string } = {}): Promise<number> {
  const batch = opts.batch ?? 64;
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error("Invalid embedding batch size");
  if (opts.max !== undefined && (!Number.isSafeInteger(opts.max) || opts.max < 0)) throw new Error("Invalid embedding limit");
  let done = 0;
  let missing: string | undefined;
  for (;;) {
    opts.signal?.throwIfAborted();
    const limit = opts.max === undefined ? batch : Math.min(batch, opts.max - done);
    if (!limit) break;
    const ids = await store.segmentsMissingEmbedding(projectId, embedder.model, embedder.dimensions, limit);
    opts.signal?.throwIfAborted();
    if (ids.length === 0) break;
    const segs = await store.getSegments(ids);
    if (!segs.length) {
      const signature = JSON.stringify([...ids].sort());
      if (signature === missing) throw new Error("Pending embedding segments disappeared");
      missing = signature;
      continue;
    }
    missing = undefined;
    await store.setEmbeddings(embedder.model, embedder.dimensions, await prepareEmbeddings(embedder, segs, opts));
    done += segs.length;
  }
  return done;
}
