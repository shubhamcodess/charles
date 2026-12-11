import type { QueryLog } from "@kg/core";
import { combine, DEFAULT_WEIGHTS, type Features, type RankWeights } from "./priors.js";

/**
 * Learning to rank from the feedback agents and people give on results. Each logged query keeps the
 * features of what it returned; feedback says which results helped. From that come preference pairs:
 * a helpful result over an unhelpful one, and (at half weight) a helpful result over unjudged results
 * shown above it, which the reader passed over. A pairwise logistic regression, pulled toward the
 * current weights, gives new weights. They are only proposed: the change per weight is bounded and
 * shrinks when there is little feedback, the penalty for contradicted or drifted content never
 * weakens, and nothing is applied unless held-out pairs are ordered at least as well as before.
 */

export const FEATURE_KEYS = ["rerank", "fusion", "freshness", "authority", "proximity", "popularity", "verified", "status"] as const;
type FeatureKey = (typeof FEATURE_KEYS)[number];
const WEIGHT_OF: Record<FeatureKey, keyof RankWeights> = {
  rerank: "rerank", fusion: "fusion", freshness: "freshness", authority: "authority", proximity: "proximity", popularity: "popularity", verified: "verified", status: "statusPenalty",
};
/** combine() subtracts the status penalty, so its feature enters the model negated. */
const SIGN: Record<FeatureKey, number> = { rerank: 1, fusion: 1, freshness: 1, authority: 1, proximity: 1, popularity: 1, verified: 1, status: -1 };

export interface PreferencePair {
  queryId: string;
  better: Features;
  worse: Features;
  weight: number;
}

export interface LearnOptions {
  /** Fewest pairs before anything is proposed. */
  minPairs: number;
  /** Fewest distinct queries with feedback. */
  minQueries: number;
  /** Largest change to any one weight. */
  maxShift: number;
  /** Pairs at which the learned change counts half (confidence = n / (n + k)). */
  halfConfidencePairs: number;
  /** Pull toward the current weights. */
  l2: number;
  iterations: number;
  /** Weight of a helpful result over an unjudged one ranked above it. */
  skipAboveWeight: number;
}

export const DEFAULT_LEARN: LearnOptions = { minPairs: 30, minQueries: 10, maxShift: 0.15, halfConfidencePairs: 200, l2: 0.05, iterations: 400, skipAboveWeight: 0.5 };

export interface LearnReport {
  queries: number;
  pairs: number;
  /** Share of held-out pairs (by weight) the weights order correctly. */
  heldOut: { pairs: number; before: number; after: number };
  current: RankWeights;
  proposed: RankWeights;
  /** False when there is too little feedback or the proposal orders held-out pairs worse. */
  recommended: boolean;
  reason: string;
}

const isFeatures = (f: Record<string, number> | undefined): f is Record<string, number> & Features => !!f && FEATURE_KEYS.every((k) => typeof f[k] === "number");

/** Preference pairs from logged queries that received feedback. */
export function feedbackPairs(logs: QueryLog[], skipAboveWeight = DEFAULT_LEARN.skipAboveWeight): PreferencePair[] {
  const out: PreferencePair[] = [];
  for (const q of logs) {
    const feats = q.features ?? {};
    const helpful = new Set((q.helpful ?? []).filter((id) => isFeatures(feats[id])));
    const unhelpful = new Set((q.unhelpful ?? []).filter((id) => isFeatures(feats[id]) && !helpful.has(id)));
    if (!helpful.size) continue;
    for (const h of helpful) {
      const better = feats[h] as unknown as Features;
      for (const u of unhelpful) out.push({ queryId: q.id, better, worse: feats[u] as unknown as Features, weight: 1 });
      const pos = q.resultIds.indexOf(h);
      for (let j = 0; j < pos; j++) {
        const id = q.resultIds[j]!;
        if (helpful.has(id) || unhelpful.has(id) || !isFeatures(feats[id])) continue;
        out.push({ queryId: q.id, better, worse: feats[id] as unknown as Features, weight: skipAboveWeight });
      }
    }
  }
  return out;
}

const vec = (w: RankWeights): number[] => FEATURE_KEYS.map((k) => w[WEIGHT_OF[k]]);
const toWeights = (v: number[]): RankWeights => Object.fromEntries(FEATURE_KEYS.map((k, i) => [WEIGHT_OF[k], round(v[i]!)])) as unknown as RankWeights;
const diff = (p: PreferencePair): number[] => FEATURE_KEYS.map((k) => SIGN[k] * (p.better[k] - p.worse[k]));
const round = (x: number) => Math.round(x * 1000) / 1000;

/** Weighted share of pairs ordered correctly (ties count half). */
export function pairAccuracy(pairs: PreferencePair[], w: RankWeights): number {
  let ok = 0;
  let all = 0;
  for (const p of pairs) {
    const a = combine(p.better, w);
    const b = combine(p.worse, w);
    ok += p.weight * (a > b ? 1 : a === b ? 0.5 : 0);
    all += p.weight;
  }
  return all ? ok / all : 0;
}

/** Pairwise logistic regression by gradient descent, kept non-negative and pulled toward `start`. */
function fit(pairs: PreferencePair[], start: number[], o: LearnOptions): number[] {
  const xs = pairs.map(diff);
  const total = pairs.reduce((s, p) => s + p.weight, 0) || 1;
  // The model is scale-free, but the score has thresholds tied to the current scale: fit at a
  // larger scale (margins of a useful size), then scale back.
  const scale = 8;
  let w = start.map((x) => x * scale);
  const anchor = [...w];
  const lr = 0.5;
  for (let it = 0; it < o.iterations; it++) {
    const g = new Array<number>(w.length).fill(0);
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i]!;
      const m = x.reduce((s, xi, j) => s + xi * w[j]!, 0);
      const coef = -pairs[i]!.weight / (1 + Math.exp(m));
      for (let j = 0; j < w.length; j++) g[j]! += (coef * x[j]!) / total;
    }
    for (let j = 0; j < w.length; j++) g[j]! += o.l2 * (w[j]! - anchor[j]!);
    w = w.map((wj, j) => Math.max(0, wj - lr * g[j]!));
  }
  // Back to the current scale: keep the sum of the additive weights.
  const additive = (v: number[]) => v.reduce((s, x, j) => s + (FEATURE_KEYS[j] === "status" ? 0 : x), 0);
  const k = additive(start) / (additive(w) || 1);
  return w.map((x) => x * k);
}

/** Splits pairs by query: about one query in five is held out. */
function split(pairs: PreferencePair[]): { train: PreferencePair[]; test: PreferencePair[] } {
  const ids = [...new Set(pairs.map((p) => p.queryId))].sort();
  const held = new Set(ids.filter((_, i) => i % 5 === 4));
  return { train: pairs.filter((p) => !held.has(p.queryId)), test: pairs.filter((p) => held.has(p.queryId)) };
}

export function learnWeights(logs: QueryLog[], current: RankWeights = DEFAULT_WEIGHTS, opts: Partial<LearnOptions> = {}): LearnReport {
  const o = { ...DEFAULT_LEARN, ...opts };
  const pairs = feedbackPairs(logs, o.skipAboveWeight);
  const queries = new Set(pairs.map((p) => p.queryId)).size;
  const base = { queries, pairs: pairs.length, current, proposed: current, heldOut: { pairs: 0, before: 0, after: 0 } };
  if (pairs.length < o.minPairs || queries < o.minQueries) {
    return { ...base, recommended: false, reason: `not enough feedback yet: ${pairs.length} pairs from ${queries} queries (need ${o.minPairs} pairs from ${o.minQueries} queries)` };
  }
  const { train, test } = split(pairs);
  const start = vec(current);
  const learned = fit(train, start, o);
  const confidence = train.length / (train.length + o.halfConfidencePairs);
  const proposedVec = start.map((s, j) => {
    const shifted = s + Math.max(-o.maxShift, Math.min(o.maxShift, confidence * (learned[j]! - s)));
    // Penalising contradicted or drifted content is a correctness rule, not a taste: never weaker.
    return FEATURE_KEYS[j] === "status" ? Math.max(s, shifted) : Math.max(0, shifted);
  });
  const proposed = toWeights(proposedVec);
  const evalSet = test.length ? test : train;
  const before = pairAccuracy(evalSet, current);
  const after = pairAccuracy(evalSet, proposed);
  const heldOut = { pairs: evalSet.length, before: round(before), after: round(after) };
  const recommended = after >= before && (test.length > 0);
  const reason = !test.length
    ? "too few queries to hold any out; proposal not checked"
    : after >= before
      ? `orders ${Math.round(after * 100)}% of held-out pairs correctly (was ${Math.round(before * 100)}%)`
      : `would order held-out pairs worse (${Math.round(after * 100)}% vs ${Math.round(before * 100)}%)`;
  return { ...base, proposed, heldOut, recommended, reason };
}

/** Plain-text report for the CLI. */
export function formatLearnReport(r: LearnReport): string {
  const lines = [`${r.pairs} preference pairs from ${r.queries} queries with feedback.`, r.reason];
  if (r.pairs && r.proposed !== r.current) {
    lines.push("", "weight          current  proposed");
    for (const k of Object.keys(r.current) as Array<keyof RankWeights>) {
      lines.push(`${k.padEnd(15)} ${r.current[k].toFixed(3).padStart(7)}  ${r.proposed[k].toFixed(3).padStart(8)}`);
    }
  }
  return lines.join("\n");
}
