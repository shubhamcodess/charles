import { createHash, randomUUID } from "node:crypto";

/** Random id with a short readable prefix, e.g. `seg_3f9c...`. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

/** Hex SHA-256 of a string or bytes. Used for content hashing and idempotency. */
export function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

/**
 * Deterministic id derived from parts. Re-ingesting the same thing yields the same id,
 * which is what makes every pipeline step idempotent.
 */
export function stableId(prefix: string, ...parts: Array<string | number>): string {
  return `${prefix}_${sha256(parts.join("␟")).slice(0, 32)}`;
}
