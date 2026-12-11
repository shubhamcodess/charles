import { stableId, type Claim, type ClaimPredicate, type CodeRef, type Segment } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";

/**
 * Claims: small relational statements about code that a segment makes, so they can be checked
 * against the code graph. Extraction is rule-based and cheap (no model): it looks for code names
 * the project knows, and for topics, config keys and routes written in the usual shapes.
 *
 * A claim's subject is a symbol key. Its object is a symbol key (calls), a name (topic, config key,
 * "METHOD /path"), or a member name that was written but not found (exists).
 */

/** Names the project knows, including symbols that have since disappeared (exists: false). */
export class CodeIndex {
  /** Simple class name → class-like refs. */
  readonly classes = new Map<string, CodeRef[]>();
  /** "Class.member" → method refs. */
  readonly members = new Map<string, CodeRef[]>();
  /** Class symbol key → true when at least one member of it was ever scanned. */
  readonly hasMembers = new Set<string>();

  constructor(refs: CodeRef[]) {
    for (const r of refs) {
      if (r.kind === "class" || r.kind === "interface" || r.kind === "enum") {
        push(this.classes, simpleName(r.fqn), r);
      } else if (r.kind === "method") {
        const member = r.symbolKey.split("::").pop()!.replace(/\(.*$/, "");
        push(this.members, `${simpleName(r.fqn)}.${member}`, r);
        this.hasMembers.add(`${r.repo}::class::${r.fqn}`);
      }
    }
  }

  static async load(store: KnowledgeStore, projectId: string): Promise<CodeIndex> {
    return new CodeIndex(await store.listCodeRefs(projectId));
  }

  /** Prefer a ref that exists now; fall back to one that used to. */
  pickClass(name: string): CodeRef | undefined {
    return best(this.classes.get(name));
  }

  pickMember(cls: string, member: string): CodeRef | undefined {
    return best(this.members.get(`${cls}.${member}`));
  }
}

function push<T>(m: Map<string, T[]>, k: string, v: T) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

function best(refs?: CodeRef[]): CodeRef | undefined {
  if (!refs?.length) return undefined;
  return refs.find((r) => r.exists) ?? refs[0];
}

export function simpleName(fqn: string): string {
  return fqn.split(".").pop() ?? fqn;
}

/** "Class.method", "Class#method", "Class::method", with or without "()". */
const MEMBER_RE = /\b([A-Z][A-Za-z0-9]+)(?:\.|#|::)([a-z][A-Za-z0-9_]*)(?:\(\))?/g;
/** CamelCase words that look like class names. */
const CLASS_RE = /\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+)\b/g;
const ROUTE_RE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w/{}:.\-]*)/g;
/** Dotted lower-case keys (`orders.retry.max-attempts`), in backticks or after a config word. */
const CONFIG_RE = /(?:`([a-z][\w-]*(?:\.[\w-]+)+)`|\b(?:config(?:uration)?|property|setting|flag|key)\s+([a-z][\w-]*(?:\.[\w-]+)+))/g;
/** A topic: `name` next to the word topic/queue/stream, either side. */
const TOPIC_RE = /(?:\b(?:topic|queue|stream|channel)\s+`?([a-z][\w.-]*[a-z0-9])`?|`([a-z][\w.-]*[a-z0-9])`\s+(?:topic|queue|stream))/gi;

const CALL_VERB = /\b(calls?|calling|invokes?|delegates? to|hands? off to|goes through)\b/i;
const PUBLISH_VERB = /\b(publish(?:es|ed|ing)?|emits?|emitted|sends?|sent|produces?|writes?|puts?)\b/i;
const CONSUME_VERB = /\b(consumes?|consumed|listens?|subscribes?|subscribed|reads? from|pulls? from)\b/i;
const CONFIG_VERB = /\b(reads?|uses?|controlled|configured|driven|depends?|honou?rs?|checks?)\b/i;
const ROUTE_VERB = /\b(exposes?|serves?|handles?|handled|maps?|mapped|implements?|backs?|backed)\b/i;
/** Statements about how something behaves: numbers, limits, retries, outcomes. */
const BEHAVIOUR = /\b(\d+|retr(?:y|ies|ied)|returns?|throws?|rejects?|times? out|timeouts?|limits?|caps?|defaults? to|at most|at least|never|always|only|must|blocks?|skips?|ignores?|fails?)\b/i;

export interface Mention {
  start: number;
  end: number;
  /** Symbol key of the resolved ref, when known. */
  ref?: CodeRef;
  /** For "Class.member" whose member is unknown: the class ref and the member name. */
  missingMember?: { cls: CodeRef; member: string };
}

export function normalizeRoute(method: string, path: string): string {
  const p = path.replace(/[.:\-]+$/, "").replace(/\{[^}]*\}|:[A-Za-z_]\w*/g, "{}").replace(/\/+$/, "") || "/";
  return `${method.toUpperCase()} ${p}`;
}

export function normalizeName(predicate: ClaimPredicate, name: string): string {
  if (predicate === "exposes-route") {
    const m = /^(\w+)\s+(\S+)$/.exec(name.trim());
    return m ? normalizeRoute(m[1]!, m[2]!) : name.trim();
  }
  if (predicate === "calls" || predicate === "exists") return name;
  return name.trim().toLowerCase();
}

/** Split into sentences, keeping offsets cheap: claims carry the sentence as their text. */
export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z`])|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function codeMentions(sentence: string, index: CodeIndex): Mention[] {
  const out: Mention[] = [];
  const taken: Array<[number, number]> = [];
  for (const m of sentence.matchAll(MEMBER_RE)) {
    const cls = index.pickClass(m[1]!);
    if (!cls) continue;
    const start = m.index!;
    const end = start + m[0].length;
    taken.push([start, end]);
    const ref = index.pickMember(m[1]!, m[2]!);
    out.push(ref ? { start, end, ref } : { start, end, missingMember: { cls, member: m[2]! } });
  }
  for (const m of sentence.matchAll(CLASS_RE)) {
    const start = m.index!;
    if (taken.some(([a, b]) => start >= a && start < b)) continue;
    const ref = index.pickClass(m[1]!);
    if (ref) out.push({ start, end: start + m[0].length, ref });
  }
  return out.sort((a, b) => a.start - b.start);
}

function subjectKey(m: Mention): string {
  return m.ref ? m.ref.symbolKey : m.missingMember!.cls.symbolKey;
}

function after<T extends { start: number }>(xs: T[], pos: number): T[] {
  return xs.filter((x) => x.start >= pos);
}

/**
 * Claims in one segment. Each sentence that names known code yields:
 * - `exists` for each code name (a "Class.member" whose member is unknown carries the member as object);
 * - one relational claim per route, config key, topic or called symbol the sentence ties to its subject;
 * - `behaviour` when the sentence states numbers or outcomes and made no relational claim.
 */
export function extractClaims(segment: Pick<Segment, "id" | "projectId" | "text">, index: CodeIndex): Claim[] {
  const claims = new Map<string, Claim>();
  const add = (predicate: ClaimPredicate, subject: string, text: string, object?: string) => {
    const obj = object === undefined ? undefined : normalizeName(predicate, object);
    const id = stableId("clm", segment.id, predicate, subject, obj ?? "");
    if (!claims.has(id)) claims.set(id, { id, projectId: segment.projectId, segmentId: segment.id, subject, predicate, ...(obj !== undefined ? { object: obj } : {}), text });
  };
  for (const sentence of sentences(segment.text)) {
    const mentions = codeMentions(sentence, index);
    if (!mentions.length) continue;
    for (const m of mentions) {
      if (m.ref) add("exists", m.ref.symbolKey, sentence);
      else add("exists", m.missingMember!.cls.symbolKey, sentence, m.missingMember!.member);
    }
    const subject = mentions[0]!;
    const sKey = subjectKey(subject);
    let relational = 0;

    const routes = [...sentence.matchAll(ROUTE_RE)].map((m) => ({ start: m.index!, name: normalizeRoute(m[1]!, m[2]!) }));
    if (routes.length && ROUTE_VERB.test(sentence)) {
      // "GET /x is handled by OrderController" names the route first: the subject is still the code.
      for (const r of routes) add("exposes-route", sKey, sentence, r.name), relational++;
    }
    const configs = [...sentence.matchAll(CONFIG_RE)].map((m) => ({ start: m.index!, name: (m[1] ?? m[2])! }));
    const topics = [...sentence.matchAll(TOPIC_RE)].map((m) => ({ start: m.index!, name: (m[1] ?? m[2])! }));
    const topicNames = new Set(topics.map((t) => t.name.toLowerCase()));
    if (topics.length) {
      const pred: ClaimPredicate | undefined = CONSUME_VERB.test(sentence) ? "consumes-from" : PUBLISH_VERB.test(sentence) ? "publishes-to" : undefined;
      if (pred) for (const t of topics) add(pred, sKey, sentence, t.name), relational++;
    }
    if (CONFIG_VERB.test(sentence)) {
      for (const c of configs) if (!topicNames.has(c.name.toLowerCase())) add("reads-config", sKey, sentence, c.name), relational++;
    }
    const verb = CALL_VERB.exec(sentence);
    if (verb && subject.ref) {
      const callee = after(mentions, verb.index).find((m) => m !== subject && m.start > subject.start);
      if (callee) add("calls", sKey, sentence, subjectKey(callee)), relational++;
    }
    if (!relational && subject.ref && BEHAVIOUR.test(sentence)) add("behaviour", subject.ref.symbolKey, sentence);
  }
  return [...claims.values()];
}

/** Extract and store claims for these segments. Returns how many claims were written. */
export async function extractAndStoreClaims(store: KnowledgeStore, projectId: string, segmentIds: string[], index?: CodeIndex): Promise<number> {
  if (!segmentIds.length) return 0;
  const idx = index ?? (await CodeIndex.load(store, projectId));
  if (!idx.classes.size && !idx.members.size) return 0;
  let n = 0;
  for (let i = 0; i < segmentIds.length; i += 200) {
    const segs = await store.getSegments(segmentIds.slice(i, i + 200));
    const claims = segs.flatMap((s) => extractClaims(s, idx));
    if (claims.length) await store.upsertClaims(claims);
    n += claims.length;
  }
  return n;
}
