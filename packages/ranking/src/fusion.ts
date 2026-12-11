import type { ScoredId } from "@kg/store";

/** Reciprocal rank fusion. Needs no score calibration across retrievers. */
export function reciprocalRankFusion(lists: Record<string, ScoredId[]>, k = 60, weights: Record<string, number> = {}): Array<{ id: string; score: number; ranks: Record<string, number> }> {
  const out = new Map<string, { id: string; score: number; ranks: Record<string, number> }>();
  for (const [name, list] of Object.entries(lists)) {
    const w = weights[name] ?? 1;
    list.forEach((item, i) => {
      const e = out.get(item.id) ?? { id: item.id, score: 0, ranks: {} };
      e.score += w / (k + i + 1);
      e.ranks[name] = i + 1;
      out.set(item.id, e);
    });
  }
  return [...out.values()].sort((a, b) => b.score - a.score);
}

/** Word shingles for near-duplicate detection. */
export function shingles(text: string, n = 4): Set<string> {
  const w = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
  const out = new Set<string>();
  if (w.length < n) out.add(w.join(" "));
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
