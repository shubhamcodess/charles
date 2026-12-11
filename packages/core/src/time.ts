/** ISO-8601 instant string. All times are stored as UTC ISO strings. */
export type Instant = string;

export const FOREVER: Instant = "9999-12-31T23:59:59.999Z";

export function now(): Instant {
  return new Date().toISOString();
}

export function toInstant(value: string | number | Date | undefined | null): Instant | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Two clocks on every fact. Valid time: when it was true in the world.
 * Record time: when we learned it (and, once replaced, when we stopped believing it).
 */
export interface Bitemporal {
  validFrom: Instant;
  validTo: Instant;
  recordedAt: Instant;
  recordEnd: Instant;
}

/** True if a fact was valid at `asOf` and was already known (and not yet retracted) at `asOf`. */
export function visibleAt(fact: Bitemporal, asOf?: Instant): boolean {
  if (!asOf) return fact.validTo === FOREVER && fact.recordEnd === FOREVER;
  return fact.validFrom <= asOf && asOf < fact.validTo && fact.recordedAt <= asOf && asOf < fact.recordEnd;
}

export function daysBetween(a: Instant, b: Instant): number {
  return Math.abs(new Date(b).getTime() - new Date(a).getTime()) / 86_400_000;
}
