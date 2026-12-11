import { estimateTokens, type Locator, type Modality } from "@kg/core";
import type { CanonicalDocument, DocumentBlock } from "@kg/connectors";

export interface SegmenterOptions {
  /** Merge small neighbours until at least this many tokens. */
  minTokens: number;
  /** Split anything bigger than this. Tables and code may reach `maxTokens * 2` before splitting. */
  maxTokens: number;
}

export const DEFAULT_SEGMENTER: SegmenterOptions = { minTokens: 200, maxTokens: 500 };

export interface SegmentDraft {
  ordinal: number;
  headingPath: string[];
  text: string;
  embedText: string;
  modality: Modality;
  locator: Locator;
  tokenCount: number;
  author?: string;
  at?: string;
  blob?: string;
}

interface Piece {
  headingPath: string[];
  text: string;
  modality: Modality;
  locator: Partial<Locator>;
  standalone: boolean;
  author?: string;
  at?: string;
  blob?: string;
}

const modalityOf = (b: DocumentBlock): Modality => b.modality ?? (b.kind === "table" ? "table" : b.kind === "code" ? "code" : "text");

/**
 * Structure-first segmenting with no model: blocks keep their heading path; small neighbours under
 * the same heading merge up to the target size; large blocks split on paragraphs, then lines; tables
 * split into row groups that repeat the header. Each segment's embedded text is prefixed with the
 * artifact title and heading path, which gives it context at zero model cost.
 */
export function segmentDocument(doc: Pick<CanonicalDocument, "title" | "blocks">, opts: SegmenterOptions = DEFAULT_SEGMENTER): SegmentDraft[] {
  const pieces: Piece[] = [];
  for (const b of doc.blocks) {
    const text = b.text.trim();
    if (!text) continue;
    const modality = modalityOf(b);
    const base = { headingPath: b.headingPath, modality, locator: b.locator ?? {}, standalone: Boolean(b.standalone) || Boolean(b.blob), author: b.author, at: b.at, blob: b.blob };
    for (const t of split(text, modality, opts)) pieces.push({ ...base, text: t });
  }
  const merged = merge(pieces, opts);
  return merged.map((p, i) => {
    const heading = p.headingPath.filter(Boolean).join(" > ");
    const embedText = [doc.title, heading, p.text].filter(Boolean).join("\n");
    return {
      ordinal: i, headingPath: p.headingPath, text: p.text, embedText, modality: p.modality, tokenCount: estimateTokens(p.text),
      locator: { ...p.locator, ...(p.headingPath.length ? { headingPath: p.headingPath } : {}) },
      ...(p.author ? { author: p.author } : {}), ...(p.at ? { at: p.at } : {}), ...(p.blob ? { blob: p.blob } : {}),
    };
  });
}

function split(text: string, modality: Modality, o: SegmenterOptions): string[] {
  const limit = modality === "table" || modality === "code" ? o.maxTokens * 2 : o.maxTokens;
  if (estimateTokens(text) <= limit) return [text];
  if (modality === "table") return splitTable(text, o.maxTokens);
  if (modality === "code") return packLines(text.split("\n"), o.maxTokens, "\n");
  const paras = text.split(/\n{2,}/).flatMap((p) => (estimateTokens(p) > o.maxTokens ? splitParagraph(p, o.maxTokens) : [p]));
  return packLines(paras, o.maxTokens, "\n\n");
}

function splitParagraph(p: string, max: number): string[] {
  const lines = p.split("\n");
  if (lines.length > 1) return packLines(lines, max, "\n");
  const sentences = p.match(/[^.!?]+(?:[.!?]+|$)\s*/g) ?? [p];
  const out = packLines(sentences.map((s) => s.trim()), max, " ");
  // A single endless "sentence": hard cut on characters.
  return out.flatMap((s) => (estimateTokens(s) > max ? (s.match(new RegExp(`[\\s\\S]{1,${max * 4}}`, "g")) ?? [s]) : [s]));
}

function packLines(items: string[], max: number, joiner: string): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const it of items) {
    const t = estimateTokens(it);
    if (cur.length && size + t > max) {
      out.push(cur.join(joiner));
      cur = [];
      size = 0;
    }
    cur.push(it);
    size += t;
  }
  if (cur.length) out.push(cur.join(joiner));
  return out;
}

function splitTable(table: string, max: number): string[] {
  const lines = table.split("\n");
  const sepIdx = lines.findIndex((l) => /^\s*\|?\s*:?-{3,}/.test(l));
  const header = sepIdx > 0 ? lines.slice(0, sepIdx + 1) : lines.slice(0, 1);
  const rows = lines.slice(header.length);
  const budget = Math.max(1, max - estimateTokens(header.join("\n")));
  return packLines(rows, budget, "\n").map((group) => `${header.join("\n")}\n${group}`);
}

const samePath = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const parentOf = (p: string[]) => p.slice(0, -1);

function commonPrefix(a: string[], b: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.min(a.length, b.length) && a[i] === b[i]; i++) out.push(a[i]!);
  return out;
}

function merge(pieces: Piece[], o: SegmenterOptions): Piece[] {
  const out: Piece[] = [];
  for (const p of pieces) {
    const last = out[out.length - 1];
    const canMerge =
      last && !last.standalone && !p.standalone && last.modality === "text" && p.modality === "text" &&
      estimateTokens(last.text) < o.minTokens && estimateTokens(last.text) + estimateTokens(p.text) <= o.maxTokens &&
      (samePath(last.headingPath, p.headingPath) || samePath(parentOf(p.headingPath), last.headingPath) || samePath(parentOf(last.headingPath), parentOf(p.headingPath)));
    if (!canMerge) {
      out.push({ ...p });
      continue;
    }
    // Keep a sub-heading visible inside the merged text when the path changes.
    const prefix = commonPrefix(last.headingPath, p.headingPath);
    const lastLabel = !samePath(last.headingPath, prefix) && !last.text.startsWith("#") ? `${"#".repeat(Math.min(last.headingPath.length + 1, 6))} ${last.headingPath[last.headingPath.length - 1]}\n` : "";
    const label = !samePath(p.headingPath, prefix) ? `${"#".repeat(Math.min(p.headingPath.length + 1, 6))} ${p.headingPath[p.headingPath.length - 1]}\n` : "";
    last.text = `${lastLabel}${last.text}\n\n${label}${p.text}`;
    last.headingPath = prefix;
    last.locator = mergeLocator(last.locator, p.locator);
  }
  return out;
}

function mergeLocator(a: Partial<Locator>, b: Partial<Locator>): Partial<Locator> {
  const out: Partial<Locator> = { ...a };
  if (b.lineEnd !== undefined) out.lineEnd = b.lineEnd;
  if (b.timeEnd !== undefined) out.timeEnd = b.timeEnd;
  if (a.page === undefined && b.page !== undefined) out.page = b.page;
  return out;
}
