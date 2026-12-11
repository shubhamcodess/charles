import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, rename } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import type { ImageDescription, Keyframe, MediaProcessor, Transcriber, TranscriptPiece, VisionDescriber } from "@kg/inference";
import { AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS, edgeSentence, type CanonicalDocument, type DocumentBlock } from "@kg/connectors";

/**
 * Images, recordings and videos become ordinary blocks: what a picture shows, what was said and
 * when, and what was on screen. Everything is local: OCR and the vision model read pictures, the
 * transcriber reads audio, and the original file is kept by hash so a citation can open it.
 */

export interface MediaDeps {
  processor: MediaProcessor;
  transcriber: Transcriber;
  vision: VisionDescriber;
  /** Data directory: blobs live under <dataDir>/blobs/sha256 and are stored relative to it. */
  dataDir: string;
  /** Scratch space for extracted audio and keyframes. */
  workDir: string;
  /** Transcription language; leave unset to let the model detect it (meetings mix English and Hindi). */
  language?: string;
  moments?: MomentOptions;
  /** Keyframes closer than this many bits of perceptual hash count as the same picture. */
  phashDistance?: number;
  /**
   * Which file the models read. "blob" (default) is the copy in the data directory: the perception
   * worker only opens files under the data directory. "original" is for the stand-in models, which
   * read helper files (subtitles, descriptions) that sit next to the original.
   */
  readFrom?: "blob" | "original";
}

export interface MomentOptions {
  /** A moment ends at a speaker change or a pause once it is at least this long (seconds). */
  minSeconds: number;
  /** ...and always ends by this length. */
  maxSeconds: number;
  /** Silence that counts as a pause. */
  gapSeconds: number;
}

export const DEFAULT_MOMENTS: MomentOptions = { minSeconds: 30, maxSeconds: 90, gapSeconds: 2 };

export type MediaType = "image" | "audio" | "video";

export function mediaTypeOf(path: string): MediaType | undefined {
  const ext = extname(path).slice(1).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  return undefined;
}

export async function fileSha256(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** Copy a file into the hash-addressed blob store. Returns the hash and the path relative to the data directory. */
export async function storeBlob(dataDir: string, path: string): Promise<{ sha: string; blob: string; absolute: string }> {
  const sha = await fileSha256(path);
  const ext = extname(path).toLowerCase().replace(/[^.a-z0-9]/g, "");
  const dir = join(resolve(dataDir), "blobs", "sha256", sha.slice(0, 2));
  const absolute = join(dir, `${sha}${ext}`);
  if (!existsSync(absolute)) {
    await mkdir(dir, { recursive: true });
    const tmp = `${absolute}.${process.pid}.tmp`;
    await copyFile(path, tmp);
    await rename(tmp, absolute);
  }
  return { sha, blob: relative(resolve(dataDir), absolute), absolute };
}

/** A blob path from the store, resolved and confined to the data directory. */
export function blobPath(dataDir: string, blob: string): string {
  const root = resolve(dataDir);
  const abs = resolve(root, blob);
  if (abs !== root && !abs.startsWith(root + "/") && !abs.startsWith(root + "\\")) throw new Error("blob path outside the data directory");
  return abs;
}

/**
 * Group transcript pieces into moments a person would cite: 30 to 90 seconds, cut at a change of
 * speaker or a pause once long enough, so one moment is one point in a conversation.
 */
export function buildMoments(pieces: TranscriptPiece[], o: MomentOptions = DEFAULT_MOMENTS): TranscriptPiece[][] {
  const sorted = [...pieces].filter((p) => p.text.trim()).sort((a, b) => a.start - b.start);
  const out: TranscriptPiece[][] = [];
  let cur: TranscriptPiece[] = [];
  for (const p of sorted) {
    const first = cur[0];
    const last = cur[cur.length - 1];
    if (first && last) {
      const length = last.end - first.start;
      const natural = (p.speaker !== undefined && p.speaker !== last.speaker) || p.start - last.end >= o.gapSeconds;
      if ((length >= o.minSeconds && natural) || p.end - first.start > o.maxSeconds) {
        out.push(cur);
        cur = [];
      }
    }
    cur.push(p);
  }
  if (cur.length) {
    const prev = out[out.length - 1];
    const tail = cur[cur.length - 1]!.end - cur[0]!.start;
    // A short tail joins the moment before it unless that would run past the limit.
    if (prev && tail < o.minSeconds / 3 && cur[cur.length - 1]!.end - prev[0]!.start <= o.maxSeconds) prev.push(...cur);
    else out.push(cur);
  }
  return out;
}

/** One moment as text: a line per turn, with the speaker when known. */
export function momentText(moment: TranscriptPiece[]): string {
  const lines: string[] = [];
  let speaker: string | undefined;
  for (const p of moment) {
    const t = p.text.trim();
    if (p.speaker && p.speaker !== speaker) {
      lines.push(`${p.speaker}: ${t}`);
      speaker = p.speaker;
    } else if (lines.length) lines[lines.length - 1] += ` ${t}`;
    else lines.push(t);
  }
  return lines.join("\n");
}

export function hamming(a: string, b: string): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16);
    while (x) {
      d += x & 1;
      x >>= 1;
    }
  }
  return d;
}

/** Keep a keyframe only if it differs from every frame already kept (slides repeat; talking heads too). */
export function dedupeKeyframes(frames: Keyframe[], maxDistance = 6): Keyframe[] {
  const kept: Keyframe[] = [];
  for (const f of [...frames].sort((a, b) => a.time - b.time)) {
    if (!kept.some((k) => hamming(k.phash, f.phash) <= maxDistance)) kept.push(f);
  }
  return kept;
}

/** Blocks for one picture: what it is, its labels, the arrows of a diagram, and the text on it. */
export function imageBlocks(d: ImageDescription, ocr: string, heading: string[], extra: Partial<DocumentBlock> = {}): DocumentBlock[] {
  const parts: string[] = [];
  if (d.caption.trim()) parts.push(`${kindLabel(d.kind)}: ${d.caption.trim()}`);
  if (d.labels.length) parts.push(`Labels: ${d.labels.join(", ")}.`);
  if (d.edges.length) parts.push(...d.edges.map((e) => edgeSentence(e.from, e.to, e.label)));
  const text = [d.ocrText, ocr].map((s) => s.trim()).filter(Boolean);
  // OCR from two readers often repeats; keep the longer one.
  const onScreen = text.length === 2 && (text[0]!.includes(text[1]!) || text[1]!.includes(text[0]!)) ? [text[0]!.length >= text[1]!.length ? text[0]! : text[1]!] : text;
  if (onScreen.length) parts.push(`Text in the picture:\n${onScreen.join("\n")}`);
  if (!parts.length) return [];
  return [{ headingPath: heading, text: parts.join("\n"), modality: "image", standalone: true, ...extra }];
}

function kindLabel(k: ImageDescription["kind"]): string {
  return { "architecture-diagram": "Architecture diagram", "sequence-diagram": "Sequence diagram", flowchart: "Flowchart", screenshot: "Screenshot", slide: "Slide", chart: "Chart", photo: "Photo", other: "Picture" }[k];
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

export interface ExpandResult {
  doc: CanonicalDocument;
  sha: string;
  type: MediaType;
  stats: { moments: number; keyframes: number; keptFrames: number; describedFrames: number };
}

export class MediaExpander {
  constructor(readonly d: MediaDeps) {}

  /** Turn a document that points at a media file into blocks. The file is copied into the blob store first. */
  async expand(doc: CanonicalDocument, signal?: AbortSignal): Promise<ExpandResult> {
    if (!doc.mediaPath) throw new Error("document has no media file");
    const type = mediaTypeOf(doc.mediaPath);
    if (!type) throw new Error(`not a media file: ${extname(doc.mediaPath)}`);
    const { sha, blob, absolute } = await storeBlob(this.d.dataDir, doc.mediaPath);
    const stats = { moments: 0, keyframes: 0, keptFrames: 0, describedFrames: 0 };
    let blocks: DocumentBlock[] = [];
    const input = this.d.readFrom === "original" && existsSync(doc.mediaPath) ? doc.mediaPath : absolute;
    if (type === "image") blocks = await this.image(input, doc.title, blob);
    else {
      const work = join(this.d.workDir, sha);
      await mkdir(work, { recursive: true });
      const audio = type === "video" ? await this.d.processor.extractAudio(input, join(work, "audio.wav")) : input;
      if (signal?.aborted) throw new Error("media cancelled");
      const pieces = await this.d.transcriber.transcribe(audio, { diarize: true, ...(this.d.language ? { language: this.d.language } : {}) });
      const moments = buildMoments(pieces, this.d.moments);
      stats.moments = moments.length;
      blocks = moments.map((m) => ({
        headingPath: ["Transcript", `${formatTime(m[0]!.start)}-${formatTime(m[m.length - 1]!.end)}`],
        text: momentText(m), modality: "transcript" as const, standalone: true,
        locator: { timeStart: m[0]!.start, timeEnd: m[m.length - 1]!.end },
        ...(m[0]!.speaker && m.every((p) => p.speaker === m[0]!.speaker) ? { author: m[0]!.speaker } : {}),
      }));
      if (type === "video") {
        if (signal?.aborted) throw new Error("media cancelled");
        const frames = await this.d.processor.keyframes(input, join(work, "frames"));
        const kept = dedupeKeyframes(frames, this.d.phashDistance ?? 6);
        stats.keyframes = frames.length;
        stats.keptFrames = kept.length;
        for (const f of kept) {
          if (signal?.aborted) throw new Error("media cancelled");
          const frameBlocks = await this.frame(f);
          if (frameBlocks.length) stats.describedFrames++;
          blocks.push(...frameBlocks);
        }
        // Reading order follows the recording.
        blocks.sort((a, b) => (a.locator?.timeStart ?? 0) - (b.locator?.timeStart ?? 0));
      }
    }
    const { mediaPath: _m, ...rest } = doc;
    return { doc: { ...rest, blocks: [...doc.blocks, ...blocks], blob, metadata: { ...(doc.metadata ?? {}), mediaSha: sha, mediaType: type } }, sha, type, stats };
  }

  private async image(path: string, title: string, blob: string): Promise<DocumentBlock[]> {
    const [d, ocr] = await Promise.all([this.d.vision.describe(path), this.d.processor.ocr(path)]);
    return imageBlocks(d, ocr, [title], { blob });
  }

  /**
   * One kept frame. Slides, diagrams and charts get a description; screenshots only their text;
   * photos and frames with nothing readable (a face on a call) are left out.
   */
  private async frame(f: Keyframe): Promise<DocumentBlock[]> {
    const d = await this.d.vision.describe(f.imagePath, "frame from a recording");
    if (d.kind === "photo") return [];
    const ocr = await this.d.processor.ocr(f.imagePath);
    // Screenshots and unknown frames keep only their text; an unknown frame with no text is dropped.
    const textOnly = d.kind === "screenshot" || d.kind === "other";
    const described = textOnly ? { ...d, caption: d.kind === "screenshot" ? d.caption : "", labels: [], nodes: [], edges: [] } : d;
    const heading = ["Screen", formatTime(f.time)];
    if (!imageBlocks(described, ocr, heading).length) return [];
    const stored = await storeBlob(this.d.dataDir, f.imagePath);
    return imageBlocks(described, ocr, heading, { modality: "frame", locator: { timeStart: f.time }, blob: stored.blob });
  }
}
