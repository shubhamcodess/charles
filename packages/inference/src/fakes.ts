import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { createHash } from "node:crypto";
import { sha256, splitIdentifier, tokenize } from "@kg/core";
import { NativeConverter, parseSubtitles } from "./native.js";
import type {
  DecisionModel,
  EmbedInput,
  Embedder,
  Extractor,
  ImageDescription,
  Keyframe,
  MediaProcessor,
  ModelSuite,
  Reranker,
  TranscriptPiece,
  Transcriber,
  Verdict,
  VisionDescriber,
} from "./ports.js";

/**
 * Deterministic stand-ins for every model. They make the whole system runnable and testable on a
 * machine without model weights (CI, this cloud workspace). They are NOT quality models: real runs
 * use the perception worker, Ollama and llama.cpp (see http.ts).
 */

function hashToIndex(token: string, dims: number): { index: number; sign: number } {
  const h = createHash("md5").update(token).digest();
  return { index: h.readUInt32LE(0) % dims, sign: (h[4]! & 1) === 0 ? 1 : -1 };
}

/** Feature-hashing embedder over word unigrams, bigrams and character trigrams. L2-normalized. */
export class HashingEmbedder implements Embedder {
  readonly model: string;
  constructor(readonly dimensions = 256, model = "fake/hashing-embedder") {
    this.model = model;
  }

  async embed(inputs: EmbedInput[]): Promise<number[][]> {
    return inputs.map((i) => this.vector(i.text ?? (i.imagePath ? basename(i.imagePath) : i.audioPath ? basename(i.audioPath) : "")));
  }

  vector(text: string): number[] {
    const v = new Array<number>(this.dimensions).fill(0);
    const words = tokenize(text);
    const add = (feature: string, weight: number) => {
      const { index, sign } = hashToIndex(feature, this.dimensions);
      v[index]! += sign * weight;
    };
    for (let i = 0; i < words.length; i++) {
      add(`w:${words[i]}`, 1);
      if (i + 1 < words.length) add(`b:${words[i]} ${words[i + 1]}`, 0.5);
      const w = words[i]!;
      for (let j = 0; j + 3 <= w.length; j++) add(`c:${w.slice(j, j + 3)}`, 0.15);
    }
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  }
}

/** Token-overlap reranker (BM25-like saturation), squashed to 0..1. */
export class LexicalReranker implements Reranker {
  readonly model = "fake/lexical-reranker";

  async rerank(query: string, documents: string[]): Promise<number[]> {
    const q = [...new Set(tokenize(query))];
    if (q.length === 0) return documents.map(() => 0);
    return documents.map((d) => {
      const toks = tokenize(d);
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      let s = 0;
      for (const t of q) {
        const f = tf.get(t) ?? 0;
        s += (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (toks.length / 120)));
      }
      return 1 - Math.exp(-s / q.length);
    });
  }
}

const DECISION_CUES =
  /\b(we (have )?(decided|agreed|chose|will use|are going with|settled on)|decision(?=\s*:)|it was decided|must always|must never|should always|should never|from now on|going forward|we no longer|is deprecated|adr[- ]?\d+|status\s*:\s*accepted|agreed (to|that))\b/i;
const NEGATION = /\b(not|no|never|without|doesn't|does not|isn't|is not|won't|cannot|can't|removed|deprecated|no longer)\b/i;

/**
 * Cue-based decision model. Recognizes decision language, relevance by token overlap, and
 * supported/contradicted/insufficient by overlap plus negation mismatch.
 */
export class HeuristicDecisionModel implements DecisionModel {
  readonly model = "fake/heuristic-decisions";

  async yesNo(question: string, passages: string[]): Promise<number[]> {
    const asksDecision = /decision|rule|agreement/i.test(question);
    const q = new Set(tokenize(question));
    return passages.map((p) => {
      if (asksDecision) return DECISION_CUES.test(p) ? 0.9 : 0.05;
      const toks = new Set(tokenize(p));
      let hit = 0;
      for (const t of q) if (toks.has(t)) hit++;
      return q.size === 0 ? 0 : Math.min(1, hit / Math.max(1, Math.min(q.size, 4)));
    });
  }

  async choose(text: string, labels: string[]) {
    const words = new Set(tokenize(text, true));
    const raw = labels.map((l) => {
      let s = 0.1;
      for (const w of splitIdentifier(l)) if (words.has(w)) s += 1;
      for (const w of LABEL_HINTS[l] ?? []) if (words.has(w)) s += 1;
      return s;
    });
    const total = raw.reduce((a, b) => a + b, 0);
    const probabilities: Record<string, number> = {};
    labels.forEach((l, i) => (probabilities[l] = raw[i]! / total));
    const best = labels[raw.indexOf(Math.max(...raw))]!;
    return { label: best, probabilities };
  }

  async verify(claim: string, evidence: string) {
    const c = new Set(tokenize(claim));
    const e = new Set(tokenize(evidence));
    let hit = 0;
    for (const t of c) if (e.has(t)) hit++;
    const overlap = c.size === 0 ? 0 : hit / c.size;
    let verdict: Verdict = "insufficient";
    if (overlap >= 0.5) verdict = NEGATION.test(claim) === NEGATION.test(evidence) ? "supported" : "contradicted";
    const probabilities: Record<Verdict, number> = { supported: 0.1, contradicted: 0.1, insufficient: 0.1 };
    probabilities[verdict] = 0.8;
    return { verdict, probabilities };
  }
}

/** Hints for the query-intent labels used by ranking. */
const LABEL_HINTS: Record<string, string[]> = {
  "how-it-works": ["how", "work", "works", "flow", "process", "handle", "handles"],
  "why-history": ["why", "history", "originally", "reason", "changed", "introduced"],
  "which-decision": ["decision", "decided", "agreed", "rule", "policy", "standard"],
  "how-to": ["how", "to", "setup", "run", "deploy", "configure", "runbook", "steps"],
  "who-owns": ["who", "owns", "owner", "team", "maintains", "contact"],
  "where-documented": ["where", "documented", "docs", "page", "confluence", "link"],
};

/** Reads subtitles next to the recording (`talk.mp4` → `talk.vtt` / `talk.srt`). Otherwise empty. */
export class SubtitleTranscriber implements Transcriber {
  readonly model = "subtitles";
  async transcribe(path: string): Promise<TranscriptPiece[]> {
    const stem = path.slice(0, path.length - extname(path).length);
    for (const ext of [".vtt", ".srt"]) {
      if (existsSync(stem + ext)) return parseSubtitles(await readFile(stem + ext, "utf8"));
    }
    return [];
  }
}

/** Reads `<image>.json` (an ImageDescription) next to an image if present; otherwise a filename caption. */
export class SidecarVision implements VisionDescriber {
  readonly model = "fake/sidecar-vision";
  async describe(imagePath: string): Promise<ImageDescription> {
    const sidecar = `${imagePath}.json`;
    if (existsSync(sidecar)) return { ...emptyDescription(), ...(JSON.parse(await readFile(sidecar, "utf8")) as Partial<ImageDescription>) };
    return { ...emptyDescription(), caption: basename(imagePath, extname(imagePath)).replace(/[-_]+/g, " ") };
  }
}

export function emptyDescription(): ImageDescription {
  return { kind: "other", caption: "", labels: [], nodes: [], edges: [], ocrText: "" };
}

/** Keyframes from a `<video>.keyframes.json` sidecar; OCR from `<image>.txt`. */
export class SidecarMedia implements MediaProcessor {
  async keyframes(videoPath: string): Promise<Keyframe[]> {
    const sidecar = `${videoPath}.keyframes.json`;
    if (!existsSync(sidecar)) return [];
    return JSON.parse(await readFile(sidecar, "utf8")) as Keyframe[];
  }
  async ocr(imagePath: string): Promise<string> {
    const sidecar = `${imagePath}.txt`;
    return existsSync(sidecar) ? readFile(sidecar, "utf8") : "";
  }
  async extractAudio(videoPath: string): Promise<string> {
    return videoPath;
  }
}

/**
 * Rule-based extractor for decision records, used when no LLM is available. Understands the
 * schema used by the ledger (statement, rationale, scope, decidedAt, deciders, status, alternatives).
 */
export class RuleExtractor implements Extractor {
  readonly model = "fake/rule-extractor";
  async extract<T>(_instruction: string, input: string): Promise<T> {
    const sentences = input.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
    const stmt = sentences.find((s) => DECISION_CUES.test(s)) ?? sentences[0] ?? input.trim();
    const because = sentences.find((s) => /\b(because|since|so that|due to|reason)\b/i.test(s));
    const scope = [...new Set((input.match(/\b[a-z]+(?:-[a-z0-9]+)+\b/g) ?? []).filter((w) => /service|api|gateway|consumer|producer|db|svc/.test(w)))];
    const status = /\b(rejected|discarded)\b/i.test(input) ? "rejected" : /\b(proposed|draft|under discussion)\b/i.test(input) ? "proposed" : "accepted";
    return { statement: stmt, rationale: because, scope, deciders: [], status, alternatives: [] } as T;
  }
}

/** A complete fake suite. Dimensions default to 256 to keep tests small. */
export function fakeModelSuite(dimensions = 256): ModelSuite {
  return {
    embedder: new HashingEmbedder(dimensions),
    reranker: new LexicalReranker(),
    decisions: new HeuristicDecisionModel(),
    transcriber: new SubtitleTranscriber(),
    converters: [new NativeConverter()],
    vision: new SidecarVision(),
    media: new SidecarMedia(),
    extractor: new RuleExtractor(),
  };
}

/** Stable fingerprint of a model suite, recorded in snapshots. */
export function suiteFingerprint(suite: ModelSuite): string {
  return sha256([suite.embedder.model, suite.embedder.dimensions, suite.reranker.model, suite.decisions.model].join("|")).slice(0, 16);
}
