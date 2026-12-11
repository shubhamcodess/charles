import { DEFAULT_DECAY_DAYS, type ArtifactKind, type Segment } from "@kg/core";

export interface RankWeights {
  rerank: number;
  fusion: number;
  freshness: number;
  authority: number;
  proximity: number;
  popularity: number;
  verified: number;
  /** Subtracted for contradicted content (and superseded content outside history questions). */
  statusPenalty: number;
}

/** Hand-set starting weights. Every query is logged with its features so these can be learned later. */
export const DEFAULT_WEIGHTS: RankWeights = {
  rerank: 0.55,
  fusion: 0.1,
  freshness: 0.1,
  authority: 0.12,
  proximity: 0.1,
  popularity: 0.03,
  verified: 0.05,
  statusPenalty: 0.5,
};

export interface Features {
  rerank: number;
  fusion: number;
  freshness: number;
  authority: number;
  proximity: number;
  popularity: number;
  verified: number;
  status: number;
}

/** Freshness in 0..1 by half-life per kind. Kinds without decay (commits, PRs, decisions) stay at 1. */
export function freshness(kind: ArtifactKind, at: string | undefined, now: number, history: boolean, decay: Record<ArtifactKind, number | null> = DEFAULT_DECAY_DAYS): number {
  if (history || !at) return 1;
  const halfLife = decay[kind];
  if (!halfLife) return 1;
  const days = Math.max(0, (now - Date.parse(at)) / 86_400_000);
  return Math.pow(0.5, days / halfLife);
}

/** 1 for anything penalised, 0 otherwise. Superseded content is fine in history questions. */
export function statusPenalty(s: Segment, history: boolean): number {
  if (s.status === "contradicted" || s.verification === "drifted") return 1;
  if ((s.status === "superseded" || s.priors?.refersToSuperseded) && !history) return 1;
  return 0;
}

export function verifiedBoost(s: Segment): number {
  return s.verification === "verified" ? 1 : 0;
}

export function combine(f: Features, w: RankWeights = DEFAULT_WEIGHTS): number {
  return (
    w.rerank * f.rerank +
    w.fusion * f.fusion +
    w.freshness * f.freshness +
    w.authority * f.authority +
    w.proximity * f.proximity +
    w.popularity * f.popularity +
    w.verified * f.verified -
    w.statusPenalty * f.status
  );
}
