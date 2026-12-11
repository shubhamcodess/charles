/** Rough token estimate (about 4 characters per token for English and code). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Split an identifier into lower-case words: camelCase, PascalCase, snake_case, kebab-case, dotted. */
export function splitIdentifier(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/**
 * Normalize a name so that `OrderService`, `order-service`, `order_service` and `order service`
 * all compare equal: lower-case words joined by a single space.
 */
export function normalizeName(name: string): string {
  return splitIdentifier(name).join(" ");
}

const STOPWORDS = new Set(
  "a an and are as at be but by for from has have how i if in into is it its of on or that the their them then there these this to was we were what when where which who why will with you your does do did not no can should would".split(
    " ",
  ),
);

/** Lower-case word tokens for lexical search; identifiers are split into their words too. */
export function tokenize(text: string, keepStopwords = false): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[^A-Za-z0-9_\-.]+/)) {
    if (!raw) continue;
    const parts = splitIdentifier(raw);
    const whole = raw.toLowerCase().replace(/^[.\-_]+|[.\-_]+$/g, "");
    if (parts.length > 1 && whole) out.push(whole);
    for (const p of parts) if (keepStopwords || !STOPWORDS.has(p)) out.push(p);
  }
  return out;
}

export function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}
