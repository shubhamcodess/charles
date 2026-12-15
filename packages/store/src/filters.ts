import { FOREVER, type Decision, type Segment } from "@kg/core";
import type { DecisionFilter, SegmentFilter } from "./port.js";

/** Shared filter semantics so both adapters agree (the contract tests check this). */
export function segmentMatches(s: Segment, f: SegmentFilter | undefined): boolean {
  if (!f) return s.recordEnd === FOREVER && s.validTo === FOREVER && s.status !== "removed" && s.status !== "superseded";
  if (f.kinds?.length && !f.kinds.includes(s.kind)) return false;
  if (f.modalities?.length && !f.modalities.includes(s.modality)) return false;
  if (f.repos?.length && (!s.repo || !f.repos.includes(s.repo))) return false;
  if (f.sourceIds?.length && !f.sourceIds.includes(s.sourceId)) return false;
  if (f.artifactIds?.length && !f.artifactIds.includes(s.artifactId)) return false;
  if (f.verification?.length && !f.verification.includes(s.verification)) return false;
  if (f.includeHistory) return f.asOf ? s.validFrom <= f.asOf : true;
  // asOf is valid time: what was true then, including text that was later edited (D-051).
  if (f.asOf) return s.validFrom <= f.asOf && f.asOf < s.validTo;
  return s.recordEnd === FOREVER && s.validTo === FOREVER && s.status !== "removed" && s.status !== "superseded";
}

export function decisionMatches(d: Decision, f: DecisionFilter | undefined): boolean {
  if (!f) return true;
  if (f.status?.length && !f.status.includes(d.status)) return false;
  if (f.scope?.length) {
    const want = f.scope.map((x) => x.toLowerCase());
    if (!d.scope.some((s) => want.includes(s.toLowerCase()))) return false;
  }
  if (f.asOf && !(d.validFrom <= f.asOf && f.asOf < d.validTo)) return false;
  return true;
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
