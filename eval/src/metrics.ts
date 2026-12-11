/** Retrieval metrics over a ranked list of ids and graded judgments (2 = answers it, 1 = helps). */
export type Judgments = Record<string, number>;

export function recallAt(ranked: string[], rel: Judgments, k: number): number {
  const wanted = Object.keys(rel).filter((id) => rel[id]! > 0);
  if (!wanted.length) return 0;
  const top = new Set(ranked.slice(0, k));
  return wanted.filter((id) => top.has(id)).length / wanted.length;
}

export function ndcgAt(ranked: string[], rel: Judgments, k: number): number {
  const gain = (g: number) => 2 ** g - 1;
  const dcg = ranked.slice(0, k).reduce((s, id, i) => s + gain(rel[id] ?? 0) / Math.log2(i + 2), 0);
  const ideal = Object.values(rel).filter((g) => g > 0).sort((a, b) => b - a).slice(0, k)
    .reduce((s, g, i) => s + gain(g) / Math.log2(i + 2), 0);
  return ideal ? dcg / ideal : 0;
}

/** Reciprocal rank of the first item judged 2 (or any relevant item when none is judged 2). */
export function reciprocalRank(ranked: string[], rel: Judgments): number {
  const best = Math.max(0, ...Object.values(rel));
  const i = ranked.findIndex((id) => (rel[id] ?? 0) >= best && best > 0);
  return i < 0 ? 0 : 1 / (i + 1);
}

/** True when a known-stale item outranks every current item judged relevant. */
export function freshnessViolation(ranked: string[], rel: Judgments, stale: string[] = []): boolean {
  if (!stale.length) return false;
  const firstStale = ranked.findIndex((id) => stale.includes(id));
  if (firstStale < 0) return false;
  const firstGood = ranked.findIndex((id) => (rel[id] ?? 0) > 0);
  return firstGood < 0 || firstStale < firstGood;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}
