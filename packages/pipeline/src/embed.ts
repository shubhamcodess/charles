import type { EmbedInput, Embedder } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { blobPath } from "./media.js";

/**
 * Embed every segment of a project that has no vector for this model yet, in batches. With
 * `dataDir`, pictures (images and video frames) are passed to the embedder with their text, for
 * models that embed both into one space; text-only models ignore the picture.
 */
export async function embedPending(store: KnowledgeStore, embedder: Embedder, projectId: string, opts: { batch?: number; max?: number; signal?: AbortSignal; dataDir?: string } = {}): Promise<number> {
  const batch = opts.batch ?? 64;
  let done = 0;
  for (;;) {
    if (opts.signal?.aborted) break;
    const ids = await store.segmentsMissingEmbedding(projectId, embedder.model, embedder.dimensions, batch);
    if (ids.length === 0) break;
    const segs = await store.getSegments(ids);
    const inputs: EmbedInput[] = segs.map((s) => {
      if (!opts.dataDir || !s.blob || (s.modality !== "image" && s.modality !== "frame")) return { text: s.embedText };
      try {
        return { text: s.embedText, imagePath: blobPath(opts.dataDir, s.blob) };
      } catch {
        return { text: s.embedText };
      }
    });
    const vectors = await embedder.embed(inputs, "document");
    await store.setEmbeddings(embedder.model, embedder.dimensions, segs.map((s, i) => ({ segmentId: s.id, vector: vectors[i]! })));
    done += segs.length;
    if (opts.max && done >= opts.max) break;
  }
  return done;
}
