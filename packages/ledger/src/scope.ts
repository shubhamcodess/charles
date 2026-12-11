import type { Lexicon, LexiconEntry } from "@kg/linking";

export interface ResolvedScope {
  /** Scope names: canonical lexicon terms first, then names that did not resolve. */
  scope: string[];
  /** Code references and entities the decision affects (resolved names only). */
  targets: LexiconEntry[];
  unresolved: string[];
}

/**
 * Scope names must resolve in the lexicon. Names the recorder gave are matched first; names the
 * lexicon finds in the text itself are added. Unresolved names are kept as plain scope words but never
 * become links.
 */
export function resolveScope(names: string[], text: string, lexicon: Lexicon): ResolvedScope {
  const scope = new Map<string, string>();
  const targets = new Map<string, LexiconEntry>();
  const unresolved: string[] = [];
  const take = (surface: string, entries: LexiconEntry[]) => {
    // Ambiguous names link to every candidate, as in the linker; scope keeps the surface name once.
    scope.set(surface.toLowerCase(), surface);
    for (const e of entries) targets.set(e.targetId, e);
  };
  for (const n of names) {
    const m = lexicon.match(n);
    if (m.length) for (const x of m) take(x.surface, x.entries);
    else unresolved.push(n);
  }
  for (const x of lexicon.match(text)) take(x.surface, x.entries);
  for (const n of unresolved) if (!scope.has(n.toLowerCase())) scope.set(n.toLowerCase(), n);
  return { scope: [...scope.values()], targets: [...targets.values()], unresolved };
}
