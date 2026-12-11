/**
 * Ports for every model job. The TypeScript service owns everything except inference;
 * implementations talk to local runtimes over HTTP (see http.ts) or run deterministic fakes (fakes.ts).
 */

export type EmbedPurpose = "document" | "query" | "code-query";

export interface EmbedInput {
  text?: string;
  /** Absolute path to an image, audio clip or video frame on this machine. */
  imagePath?: string;
  audioPath?: string;
}

export interface Embedder {
  /** Registry id, stored on every vector so two models never share an index. */
  readonly model: string;
  readonly dimensions: number;
  embed(inputs: EmbedInput[], purpose: EmbedPurpose): Promise<number[][]>;
}

export interface Reranker {
  readonly model: string;
  /** Relevance scores in 0..1, one per document, same order as `documents`. */
  rerank(query: string, documents: string[]): Promise<number[]>;
}

export type Verdict = "supported" | "contradicted" | "insufficient";

/** Cheap calibrated judgments (MediaPipe Decision Maker on EmbeddingGemma 2 by default). */
export interface DecisionModel {
  readonly model: string;
  /** Probability of "yes" for each passage. */
  yesNo(question: string, passages: string[]): Promise<number[]>;
  /** Pick one label; returns probabilities per label. */
  choose(text: string, labels: string[]): Promise<{ label: string; probabilities: Record<string, number> }>;
  /** Three-way claim check. */
  verify(claim: string, evidence: string): Promise<{ verdict: Verdict; probabilities: Record<Verdict, number> }>;
}

export interface TranscriptPiece {
  start: number;
  end: number;
  text: string;
  speaker?: string;
}

export interface Transcriber {
  readonly model: string;
  transcribe(path: string, options?: { language?: string; diarize?: boolean }): Promise<TranscriptPiece[]>;
}

export interface ConvertedSection {
  headingPath: string[];
  text: string;
  kind: "text" | "table" | "code";
  page?: number;
}

export interface ConvertedFigure {
  /** Absolute path where the figure image was written. */
  imagePath: string;
  caption?: string;
  page?: number;
}

export interface ConvertedDocument {
  title?: string;
  markdown: string;
  sections: ConvertedSection[];
  figures: ConvertedFigure[];
}

export interface DocumentConverter {
  /** Lower-case file extensions this converter can read, without the dot. */
  supports(extension: string): boolean;
  convert(path: string, figuresDir: string): Promise<ConvertedDocument>;
}

/** Fixed output schema for images and slides (diagrams especially). */
export interface ImageDescription {
  kind: "architecture-diagram" | "sequence-diagram" | "flowchart" | "screenshot" | "slide" | "chart" | "photo" | "other";
  caption: string;
  labels: string[];
  nodes: string[];
  edges: Array<{ from: string; to: string; label?: string }>;
  ocrText: string;
}

export interface VisionDescriber {
  readonly model: string;
  describe(imagePath: string, hint?: string): Promise<ImageDescription>;
}

export interface Keyframe {
  /** Seconds from start. */
  time: number;
  imagePath: string;
  /** Perceptual hash (hex) used for de-duplication. */
  phash: string;
}

export interface MediaProcessor {
  keyframes(videoPath: string, outDir: string): Promise<Keyframe[]>;
  ocr(imagePath: string): Promise<string>;
  /** Extract the audio track to a 16 kHz mono wav for speech-to-text. */
  extractAudio(videoPath: string, outPath: string): Promise<string>;
}

/** Small-input structured extraction with a local LLM. Never used for bulk summarization. */
export interface Extractor {
  readonly model: string;
  extract<T>(instruction: string, input: string, jsonSchema: Record<string, unknown>): Promise<T>;
}

/** Everything the pipeline and ranking need, bundled. */
export interface ModelSuite {
  embedder: Embedder;
  reranker: Reranker;
  decisions: DecisionModel;
  transcriber: Transcriber;
  converters: DocumentConverter[];
  vision: VisionDescriber;
  media: MediaProcessor;
  extractor: Extractor;
}
