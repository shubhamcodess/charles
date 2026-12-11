import type { Settings } from "@kg/config";
import { fakeModelSuite, HashingEmbedder, SidecarMedia, SubtitleTranscriber } from "./fakes.js";
import {
  LlamaCppReranker,
  OllamaExtractor,
  OllamaVision,
  WorkerConverter,
  WorkerDecisionModel,
  WorkerEmbedder,
  WorkerMedia,
  WorkerReranker,
  WorkerTranscriber,
} from "./http.js";
import { NativeConverter } from "./native.js";
import type { ModelSuite } from "./ports.js";

/** Build the model suite from settings: real local runtimes, or deterministic fakes. */
export function createModelSuite(settings: Settings): ModelSuite {
  const inf = settings.inference;
  if (inf.mode === "fake") return fakeModelSuite(inf.embedDimensions);
  const w = inf.workerUrl;
  const media = new WorkerMedia(w);
  return {
    embedder: new WorkerEmbedder(w, inf.embedModel, inf.embedDimensions),
    reranker: inf.rerankUrl ? new LlamaCppReranker(inf.rerankUrl, inf.rerankModel) : new WorkerReranker(w, inf.rerankModel),
    decisions: new WorkerDecisionModel(w, "mediapipe-decision-maker/embeddinggemma-2"),
    transcriber: new WorkerTranscriber(w, "openai/whisper-large-v3-turbo"),
    converters: [new NativeConverter(), new WorkerConverter(w)],
    vision: new OllamaVision(inf.ollamaUrl, inf.visionModel, media),
    media,
    extractor: new OllamaExtractor(inf.ollamaUrl, inf.extractModel),
  };
}

export { HashingEmbedder, SidecarMedia, SubtitleTranscriber };
