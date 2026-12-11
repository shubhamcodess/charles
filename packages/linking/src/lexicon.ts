import { splitIdentifier } from "@kg/core";

/**
 * A name worth linking: a class, method, route, topic, config key, service, ticket... pointing at a
 * code reference or an entity. Several entries may share a term (ambiguous names).
 */
export interface LexiconEntry {
  term: string;
  targetId: string;
  targetType: "coderef" | "entity";
  kind: string;
  repo?: string;
  /** Base confidence for an unambiguous match of this entry (0..1). */
  weight: number;
}

export interface LexiconMatch {
  /** Character offsets in the original text. */
  start: number;
  end: number;
  surface: string;
  entries: LexiconEntry[];
}

/** Words too common to link on their own, even when capitalized like a class name. */
const COMMON = new Set(
  "data info item list map type value error result request response service config util utils helper manager handler base main test app api user model entity event message status order case file path name id key node"
    .split(" "),
);

interface Word {
  word: string;
  rawIndex: number;
  first: boolean;
  last: boolean;
  start: number;
  end: number;
}

/** Split text into sub-words with their raw-token boundaries (so "OrderService" = order|service). */
function words(text: string): { words: Word[]; raws: Array<{ raw: string; start: number; end: number }> } {
  const out: Word[] = [];
  const raws: Array<{ raw: string; start: number; end: number }> = [];
  const re = /[A-Za-z0-9_]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const raw = m[0];
    const rawIndex = raws.length;
    raws.push({ raw, start: m.index, end: m.index + raw.length });
    const parts = splitIdentifier(raw);
    parts.forEach((w, i) =>
      out.push({ word: w, rawIndex, first: i === 0, last: i === parts.length - 1, start: m!.index, end: m!.index + raw.length }),
    );
  }
  return { words: out, raws };
}

interface AcNode {
  next: Map<string, number>;
  fail: number;
  /** Pattern ids ending here. */
  out: number[];
  depth: number;
}

/**
 * Word-level Aho-Corasick. Patterns and text are both reduced to lower-case sub-words, so
 * `OrderService`, `order-service`, `order_service` and `order service` all match one pattern.
 * Matches must start and end on whole raw tokens (so `OrderService` does not match inside
 * `OrderServiceImpl`). Single-word patterns match only an exact, case-sensitive raw token of at least
 * four characters that is not a common word, which keeps "Order" (the class) from matching "order".
 */
export class Lexicon {
  private readonly nodes: AcNode[] = [{ next: new Map(), fail: 0, out: [], depth: 0 }];
  private readonly patterns: Array<{ words: string[]; term: string; entries: LexiconEntry[] }> = [];
  private readonly byKey = new Map<string, number>();
  private built = false;

  constructor(entries: Iterable<LexiconEntry> = []) {
    for (const e of entries) this.add(e);
  }

  get size(): number {
    return this.patterns.length;
  }

  add(entry: LexiconEntry): void {
    const ws = splitIdentifier(entry.term);
    if (ws.length === 0) return;
    if (ws.length === 1 && (entry.term.length < 4 || COMMON.has(ws[0]!))) return;
    const key = ws.length === 1 ? `1:${entry.term}` : ws.join(" ");
    let idx = this.byKey.get(key);
    if (idx === undefined) {
      idx = this.patterns.length;
      this.patterns.push({ words: ws, term: entry.term, entries: [] });
      this.byKey.set(key, idx);
      let n = 0;
      for (const w of ws) {
        let nx = this.nodes[n]!.next.get(w);
        if (nx === undefined) {
          nx = this.nodes.length;
          this.nodes.push({ next: new Map(), fail: 0, out: [], depth: this.nodes[n]!.depth + 1 });
          this.nodes[n]!.next.set(w, nx);
        }
        n = nx;
      }
      this.nodes[n]!.out.push(idx);
      this.built = false;
    }
    const p = this.patterns[idx]!;
    if (!p.entries.some((e) => e.targetId === entry.targetId)) p.entries.push(entry);
  }

  private build(): void {
    const queue: number[] = [];
    for (const child of this.nodes[0]!.next.values()) {
      this.nodes[child]!.fail = 0;
      queue.push(child);
    }
    while (queue.length) {
      const r = queue.shift()!;
      for (const [w, s] of this.nodes[r]!.next) {
        queue.push(s);
        let f = this.nodes[r]!.fail;
        while (f !== 0 && !this.nodes[f]!.next.has(w)) f = this.nodes[f]!.fail;
        const g = this.nodes[f]!.next.get(w);
        this.nodes[s]!.fail = g !== undefined && g !== s ? g : 0;
        this.nodes[s]!.out = [...new Set([...this.nodes[s]!.out, ...this.nodes[this.nodes[s]!.fail]!.out])];
      }
    }
    this.built = true;
  }

  /** All matches, longest first where they overlap. */
  match(text: string): LexiconMatch[] {
    if (!this.built) this.build();
    const { words: ws, raws } = words(text);
    const found: LexiconMatch[] = [];
    let n = 0;
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i]!;
      while (n !== 0 && !this.nodes[n]!.next.has(w.word)) n = this.nodes[n]!.fail;
      n = this.nodes[n]!.next.get(w.word) ?? 0;
      if (!w.last) continue;
      for (const pid of this.nodes[n]!.out) {
        const p = this.patterns[pid]!;
        const startWord = ws[i - p.words.length + 1];
        if (!startWord?.first) continue;
        const rawStart = raws[startWord.rawIndex]!;
        const rawEnd = raws[w.rawIndex]!;
        if (p.words.length === 1 && rawStart.raw !== p.term) continue;
        found.push({ start: rawStart.start, end: rawEnd.end, surface: text.slice(rawStart.start, rawEnd.end), entries: p.entries });
      }
    }
    // Drop matches contained in a longer one.
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: LexiconMatch[] = [];
    for (const m of found) {
      const last = kept[kept.length - 1];
      if (last && m.start >= last.start && m.end <= last.end) continue;
      kept.push(m);
    }
    return kept;
  }
}
