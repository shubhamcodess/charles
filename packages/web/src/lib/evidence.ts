// Pure helpers for ask and search (part 6g): filters in the address, citations, highlighting,
// the score breakdown, picture boxes and what changed between two versions of a passage.

export type AskMode = "ask" | "search";

export interface AskFilter {
  q: string;
  mode: AskMode;
  kinds: string[];
  source?: string;
  pageId?: string;
  budgetTokens?: number;
  /** YYYY-MM-DD: what was true then. */
  asOf?: string;
  history: boolean;
  offset: number;
}

export interface Locator {
  headingPath?: string[];
  page?: number;
  lineStart?: number;
  lineEnd?: number;
  timeStart?: number;
  timeEnd?: number;
  box?: [number, number, number, number];
  path?: string;
  commit?: string;
}

export const SEARCH_PAGE = 10;

const KIND_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The filter from the address, so a result list can be shared and reloaded. Bad values are dropped. */
export function askFilterFrom(p: URLSearchParams): AskFilter {
  const asOf = p.get("asOf") ?? "";
  const offset = Math.max(0, Math.floor(Number(p.get("offset")) || 0));
  const pageId = p.get("page") ?? "";
  const budget = Number(p.get("budget"));
  return {
    q: (p.get("q") ?? "").slice(0, 2000),
    mode: p.get("mode") === "search" ? "search" : "ask",
    kinds: (p.get("kind") ?? "").split(",").map((k) => k.trim()).filter((k) => KIND_NAME.test(k)),
    ...(p.get("source") ? { source: p.get("source")! } : {}),
    ...(p.get("source") && /^[1-9]\d*$/.test(pageId) ? { pageId } : {}),
    ...([500, 1000, 2000, 4000].includes(budget) ? { budgetTokens: budget } : {}),
    ...(DAY.test(asOf) && !Number.isNaN(Date.parse(asOf)) ? { asOf } : {}),
    history: p.get("history") === "1",
    offset,
  };
}

export function askFilterParams(f: AskFilter): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.q.trim()) out.q = f.q.trim();
  if (f.mode === "search") out.mode = "search";
  if (f.mode === "search" && f.kinds.length) out.kind = f.kinds.join(",");
  if (f.source) out.source = f.source;
  if (f.source && f.pageId) out.page = f.pageId;
  if (f.budgetTokens) out.budget = String(f.budgetTokens);
  if (f.asOf) out.asOf = f.asOf;
  if (f.history) out.history = "1";
  if (f.mode === "search" && f.offset) out.offset = String(f.offset);
  return out;
}

/**
 * The request body. Ask takes the sources, the date and history; kinds are a search filter, since
 * ask widens past kinds on purpose when the first pass is thin. "As of" means the end of that day.
 */
export function askBody(f: AskFilter): Record<string, unknown> {
  const common = {
    ...(f.source ? { sourceIds: [f.source] } : {}),
    ...(f.asOf ? { asOf: `${f.asOf}T23:59:59.999Z` } : {}),
    ...(f.history ? { history: true } : {}),
  };
  if (f.mode === "ask") return { question: f.q.trim(), ...common,
    ...(f.pageId && f.source ? { pageId: f.pageId, mode: "local_only" } : {}),
    ...(f.budgetTokens ? { budgetTokens: f.budgetTokens } : {}) };
  return { query: f.q.trim(), ...common, ...(f.kinds.length ? { kinds: f.kinds } : {}), limit: SEARCH_PAGE, offset: f.offset };
}

/** "1:15", "12:03", "1:02:05". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Where in its artifact a passage sits, in words: section, page, lines, time. */
export function citeWhere(l: Locator | undefined, title?: string): string {
  if (!l) return "";
  const parts: string[] = [];
  const heads = (l.headingPath ?? []).filter((h, i) => !(i === 0 && h === title));
  if (heads.length) parts.push(heads.join(" › "));
  if (l.path) parts.push(l.path);
  if (l.page !== undefined) parts.push(`page ${l.page}`);
  if (l.lineStart !== undefined) parts.push(l.lineEnd !== undefined && l.lineEnd !== l.lineStart ? `lines ${l.lineStart}–${l.lineEnd}` : `line ${l.lineStart}`);
  if (l.timeStart !== undefined) parts.push(l.timeEnd !== undefined ? `${clock(l.timeStart)}–${clock(l.timeEnd)}` : `from ${clock(l.timeStart)}`);
  if (l.box) parts.push("a region of the picture");
  return parts.join(" · ");
}

const STOP = new Set("the and for are was were that this with from what which when where who how does did why can could should would will has have had not but its into about over than then them they their there these those your our out any all".split(" "));

/** Words of a query worth marking in a passage: three letters or more, no common words. */
export function queryWords(q: string): string[] {
  return [...new Set(q.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu) ?? [])].filter((w) => w.length >= 3 && !STOP.has(w)).slice(0, 12);
}

/** Splits text into plain and marked pieces, marking words that start with a query word. */
export function highlight(text: string, q: string): Array<{ t: string; hit: boolean }> {
  const words = queryWords(q);
  if (!words.length || !text) return [{ t: text, hit: false }];
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${esc.join("|")})[\\p{L}\\p{N}]*`, "giu");
  const out: Array<{ t: string; hit: boolean }> = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ t: text.slice(last, m.index), hit: false });
    out.push({ t: m[0], hit: true });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ t: text.slice(last), hit: false });
  return out;
}

/** The score's parts in the order a person reads them, each 0..1. `status` is a penalty. */
export const FEATURES: Array<{ key: string; label: string; hint: string; penalty?: boolean }> = [
  { key: "rerank", label: "Match to the question", hint: "how well the passage answers the words asked" },
  { key: "fusion", label: "Found by search", hint: "how high full-text, meaning and graph search put it" },
  { key: "freshness", label: "Freshness", hint: "recent pages count more; commits and decisions do not age" },
  { key: "authority", label: "Source weight", hint: "an approved page or decision outweighs a chat message" },
  { key: "proximity", label: "Close to the code asked about", hint: "linked to the symbols or tickets named" },
  { key: "popularity", label: "Marked helpful before", hint: "earlier helpful marks on this passage" },
  { key: "verified", label: "Checked against the code", hint: "the claims still match the latest scan" },
  { key: "status", label: "Replaced or contradicted", hint: "a penalty: newer content says otherwise", penalty: true },
];

export const pct = (v: number | undefined) => `${Math.round(Math.max(0, Math.min(1, v ?? 0)) * 100)}%`;

export const VERIFICATION: Record<string, { label: string; tone?: "ok" | "warn" | "bad" | "info" }> = {
  verified: { label: "Matches the code", tone: "ok" },
  drifted: { label: "Code has changed", tone: "warn" },
  unverifiable: { label: "Can't be checked" },
  unverified: { label: "Not checked" },
};

export const SEGMENT_STATUS: Record<string, { label: string; tone?: "ok" | "warn" | "bad" | "info" }> = {
  superseded: { label: "Replaced", tone: "warn" },
  contradicted: { label: "Contradicted", tone: "bad" },
  removed: { label: "Removed", tone: "bad" },
};

/** A picture region as percentages of the picture, so it stays on the spot at any size. */
export function boxStyle(box: [number, number, number, number] | undefined, width: number, height: number): { left: string; top: string; width: string; height: string } | undefined {
  if (!box || !(width > 0) || !(height > 0)) return undefined;
  const [x, y, w, h] = box;
  const clamp = (v: number, hi = 100) => Math.max(0, Math.min(hi, v));
  const left = clamp((x / width) * 100);
  const top = clamp((y / height) * 100);
  const f = (v: number) => `${Math.round(v * 100) / 100}%`;
  return { left: f(left), top: f(top), width: f(clamp((w / width) * 100, 100 - left)), height: f(clamp((h / height) * 100, 100 - top)) };
}

export type DiffPiece = { t: string; op: "same" | "add" | "del" };

/**
 * What changed from one version of a passage to the next, word by word (longest common run).
 * Long passages fall back to whole-text before and after, so the page never stalls.
 */
export function wordDiff(before: string, after: string, max = 600): DiffPiece[] {
  // Each word keeps the spaces after it, so a change of several words reads as one piece.
  const words = (t: string) => t.split(/(?<=\s)(?=\S)/).filter(Boolean);
  const a = words(before);
  const b = words(after);
  if (a.length > max || b.length > max) return [{ t: before, op: "del" }, { t: after, op: "add" }];
  const n = a.length;
  const m = b.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: DiffPiece[] = [];
  const push = (t: string, op: DiffPiece["op"]) => {
    const prev = out[out.length - 1];
    if (prev && prev.op === op) prev.t += t;
    else out.push({ t, op });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push(a[i]!, "same");
      i++;
      j++;
    } else if (L[i + 1]![j]! >= L[i]![j + 1]!) push(a[i++]!, "del");
    else push(b[j++]!, "add");
  }
  while (i < n) push(a[i++]!, "del");
  while (j < m) push(b[j++]!, "add");
  return out;
}
