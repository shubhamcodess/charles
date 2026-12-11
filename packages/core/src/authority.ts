import type { ArtifactKind } from "./model.js";

/**
 * Default authority by artifact kind (0..1). Configurable per organization through packs.
 * Order: human-confirmed decision > accepted ADR > design page > Jira description > PR description
 * > review comment > meeting transcript > chat note.
 */
export const DEFAULT_AUTHORITY: Record<ArtifactKind, number> = {
  "decision-record": 1.0,
  adr: 0.9,
  page: 0.75,
  document: 0.7,
  diagram: 0.7,
  "symbol-card": 0.7,
  issue: 0.6,
  "pull-request": 0.55,
  commit: 0.5,
  "review-thread": 0.45,
  video: 0.35,
  audio: 0.35,
  image: 0.5,
  note: 0.3,
  message: 0.25,
};

/** Half-life in days for freshness decay. `null` means no decay. */
export const DEFAULT_DECAY_DAYS: Record<ArtifactKind, number | null> = {
  page: 365,
  document: 365,
  diagram: 365,
  image: 365,
  adr: null,
  "decision-record": null,
  commit: null,
  "pull-request": null,
  "review-thread": null,
  "symbol-card": null,
  issue: 365,
  video: 90,
  audio: 90,
  note: 90,
  message: 90,
};

/** Authority lowered for content that a route could not read in full (e.g. MCP without comments). */
export function partialAuthority(base: number, partialFields: string[] | undefined): number {
  if (!partialFields || partialFields.length === 0) return base;
  return Math.max(0.05, base * 0.85);
}
