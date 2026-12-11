import { now, stableId, type CodeRef, type Entity, type Link, type Segment } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { CodeGraph, CodeSymbol } from "./code-graph.js";
import { termsFor } from "./code-graph.js";
import { Lexicon, type LexiconEntry, type LexiconMatch } from "./lexicon.js";

/** Base confidence of a lexicon match by what was matched. Longer, more specific names score higher. */
const KIND_WEIGHT: Record<string, number> = {
  method: 0.95,
  class: 0.9,
  interface: 0.9,
  enum: 0.85,
  endpoint: 0.95,
  topic: 0.95,
  "config-key": 0.95,
  service: 0.9,
  file: 0.9,
  ticket: 0.98,
  component: 0.8,
  term: 0.7,
};

export function codeRefId(projectId: string, symbolKey: string): string {
  return stableId("cr", projectId, symbolKey);
}

export function lexiconEntriesForCodeRef(ref: CodeRef, symbol?: Pick<CodeSymbol, "name" | "member" | "aliases">): LexiconEntry[] {
  const classLike = ref.kind === "class" || ref.kind === "interface" || ref.kind === "enum" || ref.kind === "method";
  const name = symbol?.name ?? (classLike ? ref.fqn.split(".").pop()! : ref.fqn);
  const terms = termsFor({
    symbolKey: ref.symbolKey, repo: ref.repo, kind: ref.kind, fqn: ref.fqn, name,
    member: symbol?.member ?? (ref.kind === "method" ? ref.symbolKey.split("::").pop()?.replace(/\(.*$/, "") : undefined),
    aliases: symbol?.aliases,
  });
  return terms.map((term) => ({ term, targetId: ref.id, targetType: "coderef", kind: ref.kind, repo: ref.repo, weight: KIND_WEIGHT[ref.kind] ?? 0.8 }));
}

export function lexiconEntriesForEntity(e: Entity): LexiconEntry[] {
  return [e.name, e.key, ...(e.aliases ?? [])].filter((t, i, a) => t && a.indexOf(t) === i).map((term) => ({
    term, targetId: e.id, targetType: "entity", kind: e.kind, weight: KIND_WEIGHT[e.kind] ?? 0.8,
  }));
}

/** Build the project lexicon from stored code references and entities. */
export async function loadLexicon(store: KnowledgeStore, projectId: string): Promise<Lexicon> {
  const lex = new Lexicon();
  for (const ref of await store.listCodeRefs(projectId)) {
    if (!ref.exists) continue;
    for (const e of lexiconEntriesForCodeRef(ref)) lex.add(e);
  }
  for (const ent of await store.listEntities(projectId)) for (const e of lexiconEntriesForEntity(ent)) lex.add(e);
  return lex;
}

/**
 * Pull symbols from a code graph into stored CodeRefs. Symbols that disappeared are kept with
 * `exists: false` so old links stay explainable. Returns the names whose set changed (lexicon diff),
 * so only segments mentioning them need re-matching.
 */
export async function syncCodeRefs(store: KnowledgeStore, projectId: string, graph: CodeGraph): Promise<{ added: number; removed: number; changedTerms: string[] }> {
  const existing = new Map((await store.listCodeRefs(projectId)).map((r) => [r.symbolKey, r]));
  const seen = new Set<string>();
  const batch: CodeRef[] = [];
  const changed = new Set<string>();
  let added = 0;
  for await (const s of graph.symbols()) {
    if (seen.has(s.symbolKey)) continue;
    seen.add(s.symbolKey);
    const prev = existing.get(s.symbolKey);
    const ref: CodeRef = {
      id: codeRefId(projectId, s.symbolKey), projectId, symbolKey: s.symbolKey, repo: s.repo, kind: s.kind, fqn: s.fqn,
      path: s.path, lineStart: s.lineStart, lineEnd: s.lineEnd, lastSeenCommit: s.commit, exists: true,
    };
    if (!prev || !prev.exists) {
      added++;
      for (const t of termsFor(s)) changed.add(t);
    }
    batch.push(ref);
    if (batch.length >= 1000) await store.upsertCodeRefs(batch.splice(0));
  }
  await store.upsertCodeRefs(batch);
  let removed = 0;
  const gone: CodeRef[] = [];
  for (const [key, ref] of existing) {
    if (!seen.has(key) && ref.exists) {
      removed++;
      gone.push({ ...ref, exists: false });
      for (const e of lexiconEntriesForCodeRef(ref)) changed.add(e.term);
    }
  }
  await store.upsertCodeRefs(gone);
  return { added, removed, changedTerms: [...changed] };
}

export interface LinkOptions {
  /** Code-graph commit the lexicon was built from, recorded on every link. */
  commit?: string;
}

/**
 * Lexicon links for one segment. A name that fits several targets links to all of them at lower
 * confidence, unless other names in the same segment point to one repository (co-mention), which then
 * wins. Every link carries method, confidence and the matched text as evidence.
 */
export function lexiconLinks(segment: Segment, lexicon: Lexicon, opts: LinkOptions = {}): Link[] {
  const matches = lexicon.match(segment.text);
  if (matches.length === 0) return [];
  // Repositories named unambiguously in this segment (or the segment's own repo) break ties.
  const repoVotes = new Map<string, number>();
  if (segment.repo) repoVotes.set(segment.repo, 1);
  for (const m of matches) {
    const repos = new Set(m.entries.map((e) => e.repo).filter(Boolean));
    if (repos.size === 1) {
      const r = [...repos][0]!;
      repoVotes.set(r, (repoVotes.get(r) ?? 0) + 1);
    }
  }
  const out = new Map<string, Link>();
  for (const m of matches) {
    for (const { entry, confidence } of resolve(m, repoVotes)) {
      const id = stableId("lnk", segment.id, "MENTIONS", entry.targetId, "lexicon");
      const prev = out.get(id);
      if (prev && prev.confidence >= confidence) continue;
      out.set(id, {
        id, projectId: segment.projectId, type: "MENTIONS", from: segment.id, to: entry.targetId, method: "lexicon",
        confidence: Number(confidence.toFixed(3)), evidence: m.surface, ...(opts.commit ? { commit: opts.commit } : {}), createdAt: now(),
      });
    }
  }
  return [...out.values()];
}

function resolve(m: LexiconMatch, repoVotes: Map<string, number>): Array<{ entry: LexiconEntry; confidence: number }> {
  if (m.entries.length === 1) return [{ entry: m.entries[0]!, confidence: m.entries[0]!.weight }];
  const voted = m.entries.filter((e) => e.repo && (repoVotes.get(e.repo) ?? 0) > 0);
  if (voted.length === 1) return [{ entry: voted[0]!, confidence: voted[0]!.weight * 0.9 }];
  const pool = voted.length > 1 ? voted : m.entries;
  return pool.map((entry) => ({ entry, confidence: entry.weight / (1 + pool.length) }));
}
