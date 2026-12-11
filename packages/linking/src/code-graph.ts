import { formatSymbolKey, type CodeKind } from "@kg/core";

/** One code symbol as the knowledge layer sees it, keyed by a stable symbol key. */
export interface CodeSymbol {
  symbolKey: string;
  repo: string;
  kind: CodeKind;
  /** Fully qualified class name (for members: the declaring class). */
  fqn: string;
  /** Simple name: class name, method name, route, topic or config key. */
  name: string;
  member?: string;
  params?: string;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  commit?: string;
  /** Extra names it is known by (route paths, service names, topic names). */
  aliases?: string[];
}

/** Relations between code and the things code talks to, as a structural check needs them. */
export type CodeRelation = "calls" | "publishes-to" | "consumes-from" | "reads-config" | "exposes-route";
export const CODE_RELATIONS: CodeRelation[] = ["calls", "publishes-to", "consumes-from", "reads-config", "exposes-route"];

/** One relation fact. `object` is a symbol key for calls, otherwise a topic, config key or "METHOD /path". */
export interface CodeFact {
  subject: string;
  predicate: CodeRelation;
  object: string;
}

/**
 * The code-graph port. The knowledge layer never reads a code graph's database; it reads symbols
 * through this interface. Adapters: the code-graph MCP server (paired project) and plain git trees.
 */
export interface CodeGraph {
  readonly name: string;
  /** Current commit per repository. */
  repositories(): Promise<Array<{ repo: string; commit?: string }>>;
  /** Every linkable symbol, streamed. */
  symbols(): AsyncIterable<CodeSymbol>;
  /** Source text of a symbol, if the adapter can read it. */
  readSource?(symbolKey: string): Promise<string | undefined>;
  /** Raw node id → symbol key, when the adapter knows the repo of a node id. */
  symbolKeyForNode?(nodeId: string): Promise<string | undefined>;
  /** Relations this adapter can answer. A claim about any other relation is unverifiable. */
  relationKinds?(): Promise<CodeRelation[]>;
  /**
   * Objects reached from these subjects by one relation. Subjects are symbol keys; a class key
   * covers its methods. Objects are symbol keys (calls) or names (topics, config keys, routes).
   */
  related?(subjectKeys: string[], predicate: CodeRelation): Promise<string[]>;
}

/** A fixed list of symbols. Used in tests and for hand-maintained lexicons. */
export class StaticCodeGraph implements CodeGraph {
  readonly name = "static";
  constructor(
    private readonly items: CodeSymbol[],
    private readonly sources: Record<string, string> = {},
    private readonly facts?: CodeFact[],
  ) {}
  async relationKinds(): Promise<CodeRelation[]> {
    return this.facts ? CODE_RELATIONS : [];
  }
  async related(subjectKeys: string[], predicate: CodeRelation): Promise<string[]> {
    const subjects = new Set(subjectKeys);
    // A class key covers its methods: "repo::class::fqn" is a prefix of "repo::method::fqn::m(...)" after the kind.
    const classOf = (key: string) => key.replace(/::method::([^:]+)::.*$/, "::class::$1");
    return [...new Set((this.facts ?? []).filter((f) => f.predicate === predicate && (subjects.has(f.subject) || subjects.has(classOf(f.subject)))).map((f) => f.object))];
  }
  async repositories() {
    return [...new Set(this.items.map((s) => s.repo))].map((repo) => ({ repo, commit: this.items.find((s) => s.repo === repo)?.commit }));
  }
  async *symbols() {
    yield* this.items;
  }
  async readSource(symbolKey: string) {
    return this.sources[symbolKey];
  }
}

/** Helper to build a symbol with a correct key. */
export function codeSymbol(s: Omit<CodeSymbol, "symbolKey">): CodeSymbol {
  const keyKind = s.kind === "interface" || s.kind === "enum" ? "class" : s.kind;
  return { ...s, symbolKey: formatSymbolKey({ repo: s.repo, kind: keyKind, fqn: s.fqn, member: s.member, params: s.params }) };
}

/** Lexicon terms for a symbol: simple name, FQN, Class.member, and aliases. */
export function termsFor(s: CodeSymbol): string[] {
  const terms = new Set<string>();
  if (s.kind === "method") {
    const cls = s.fqn.split(".").pop() ?? s.fqn;
    terms.add(`${cls}.${s.member ?? s.name}`);
    // Bare method names are too ambiguous unless long and specific.
    const m = s.member ?? s.name;
    if (m.length >= 12 && /[A-Z]/.test(m)) terms.add(m);
  } else if (s.kind === "class" || s.kind === "interface" || s.kind === "enum") {
    terms.add(s.name);
    terms.add(s.fqn);
  } else {
    terms.add(s.name);
  }
  for (const a of s.aliases ?? []) terms.add(a);
  return [...terms].filter((t) => t.trim().length > 0);
}
