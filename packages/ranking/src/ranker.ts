import { createHash } from "node:crypto";
import { FOREVER, canSee, newId, now, parseSymbolKey, type Artifact, type ArtifactKind, type CodeRef, type Instant, type Link, type LinkType, type Segment, type Viewer } from "@kg/core";
import type { DecisionModel, Embedder, Reranker } from "@kg/inference";
import { codeRefId, loadLexicon, type Lexicon } from "@kg/linking";
import { segmentMatches, type KnowledgeStore, type ScoredId, type SegmentFilter } from "@kg/store";
import { jaccard, reciprocalRankFusion, shingles } from "./fusion.js";
import { combine, DEFAULT_WEIGHTS, freshness, statusPenalty, verifiedBoost, type Features, type RankWeights } from "./priors.js";
import { understandQuery, type QueryAnchor, type UnderstoodQuery } from "./query.js";

export interface RankerDeps {
  directReadSignal?: AbortSignal;
  readPage?: (projectId: string, input: AskInput, signal: AbortSignal) => Promise<EvidencePack | undefined>;
  onStage?: (stage: "graph" | "recall" | "rerank" | "gate" | "pack", ms: number) => void;
  store: KnowledgeStore;
  embedder: Embedder;
  reranker: Reranker;
  /** Relevance gate and intent routing. Without it, the gate falls back to the reranker score. */
  decisions?: DecisionModel;
  weights?: RankWeights;
  /** Learned weights for a project (see learn.ts), used in place of `weights` when set. */
  weightsFor?: (projectId: string) => RankWeights | undefined;
  clock?: () => number;
  /** How long a loaded lexicon is reused before reloading (ms). */
  lexiconTtlMs?: number;
  /** Switch recall channels or the reranker off, for ablations in the evaluation harness. All on by default. */
  channels?: RankChannels;
  /**
   * Lazy verification of the top results against code (claims checked per commit, cached). Called in
   * `ask_context` on the head of the gated results, within `verifyBudgetMs`.
   */
  verify?: (projectId: string, segmentIds: string[], deadline: number) => Promise<Array<{ segmentId: string; state: Segment["verification"]; commit?: string }>>;
  verifyBudgetMs?: number;
  /** How many of the top gated results are checked. */
  verifyTop?: number;
}

export interface RankChannels {
  text?: boolean;
  vector?: boolean;
  graph?: boolean;
  rerank?: boolean;
}

export interface RankFilters {
  pageId?: string;
  kinds?: ArtifactKind[];
  repos?: string[];
  sourceIds?: string[];
  asOf?: Instant;
  history?: boolean;
  /** Who is asking (central mode): content their source permissions do not allow is left out. */
  viewer?: Viewer;
}

export interface AskInput extends RankFilters {
  mode?: "auto" | "local_only" | "live";
  question: string;
  /** Code-graph node ids, symbol keys, ticket keys or entity/code-ref ids to anchor on. */
  anchors?: string[];
  budgetTokens?: number;
}

export interface EvidenceItem {
  segmentId: string;
  artifactId: string;
  title: string;
  kind: ArtifactKind;
  url?: string;
  repo?: string;
  locator: Segment["locator"];
  citation: string;
  text: string;
  validFrom: Instant;
  updatedAt?: Instant;
  authority: number;
  status: Segment["status"];
  verification: Segment["verification"];
  needsVerification: boolean;
  /** Code symbols this segment names that no longer exist in the latest scan. */
  missingSymbols?: string[];
  /** The code this segment is linked to (at most 12), so a reader can open each in the code graph. */
  code?: CodeMention[];
  why: string[];
  score: number;
  features: Features;
  /** Neighbouring text pulled in for very short segments. */
  context?: { after?: string };
}

/** A code symbol a segment names or changes, as the UI and agents show it. */
export interface CodeMention {
  symbolKey: string;
  name: string;
  kind: CodeRef["kind"];
  repo: string;
  path?: string;
  line?: number;
  exists: boolean;
}

export interface EvidencePack {
  retrieval?: "local" | "live" | "unavailable";
  coverage?: { partialFields: string[]; attempts: number };
  queryId: string;
  status: "ok" | "insufficient";
  items: EvidenceItem[];
  /** What was searched, so an agent can see the ground covered when results are thin. */
  tried: string[];
  suggestions: string[];
  usedTokens: number;
  budgetTokens: number;
  truncated: boolean;
  query: { intent: string; anchors: string[]; history: boolean; asOf?: Instant };
}

interface Candidate {
  segment: Segment;
  artifact: Artifact;
  fusion: number;
  proximity: number;
  why: string[];
  rerank?: number;
  features?: Features;
  score?: number;
}

interface GraphHit {
  proximity: number;
  why: string[];
}

const HOP1_TYPES: LinkType[] = ["MENTIONS", "CHANGES", "REVIEWS", "REFERENCES_TICKET", "DESCRIBES", "AFFECTS"];
const VERB: Partial<Record<LinkType, string>> = {
  MENTIONS: "mentions",
  CHANGES: "changes",
  REVIEWS: "reviews",
  REFERENCES_TICKET: "references",
  DESCRIBES: "describes",
  AFFECTS: "affects",
  LINKS_TO: "linked from",
};

/**
 * The retrieval and ranking pipeline: understand the query without an LLM, recall in parallel
 * (full text, vectors, graph expansion from anchors), fuse with RRF, rerank the top 50, apply stored
 * priors, gate with a cheap relevance check (retrying once, wider), and pack within a token budget.
 */
export class Ranker {
  private readonly lexicons = new Map<string, { lexicon: Lexicon; at: number }>();
  private readonly w: RankWeights;
  private readonly vectors = new Map<string, { expires: number; vector: Promise<number[]> }>();
  constructor(private readonly deps: RankerDeps) {
    this.w = deps.weights ?? DEFAULT_WEIGHTS;
  }

  private weights(projectId: string): RankWeights {
    return this.deps.weightsFor?.(projectId) ?? this.w;
  }

  private now(): number {
    return this.deps.clock?.() ?? Date.now();
  }

  private queryVector(projectId: string, text: string): Promise<number[]> {
    const { embedder } = this.deps;
    const key = createHash("sha256").update(JSON.stringify([projectId, embedder.model, embedder.dimensions, text])).digest("hex");
    const cached = this.vectors.get(key);
    if (cached && cached.expires > this.now()) {
      this.vectors.delete(key);
      this.vectors.set(key, cached);
      return cached.vector;
    }
    const vector = embedder.embed([{ text }], "query").then(([value]) => {
      if (!value || value.length !== embedder.dimensions) throw new Error("Invalid query embedding size");
      return value;
    });
    if (this.vectors.size >= 128) this.vectors.delete(this.vectors.keys().next().value!);
    this.vectors.set(key, { expires: this.now() + 60_000, vector });
    void vector.catch(() => { if (this.vectors.get(key)?.vector === vector) this.vectors.delete(key); });
    return vector;
  }

  invalidate(projectId?: string): void {
    this.vectors.clear();
    if (projectId) {
      this.lexicons.delete(projectId);
      this.refCache.delete(projectId);
    } else {
      this.lexicons.clear();
      this.refCache.clear();
    }
  }

  async lexicon(projectId: string): Promise<Lexicon> {
    const hit = this.lexicons.get(projectId);
    if (hit && this.now() - hit.at < (this.deps.lexiconTtlMs ?? 60_000)) return hit.lexicon;
    const lexicon = await loadLexicon(this.deps.store, projectId);
    this.lexicons.set(projectId, { lexicon, at: this.now() });
    return lexicon;
  }

  // ---------------------------------------------------------------------------
  // ask_context
  // ---------------------------------------------------------------------------

  async ask(projectId: string, input: AskInput): Promise<EvidencePack> {
    const deadline = input.pageId && input.mode !== "local_only" && this.deps.readPage ? AbortSignal.timeout(6000) : undefined;
    this.deps.directReadSignal?.throwIfAborted();
    const budget = clampBudget(input.budgetTokens);
    const q = await understandQuery(input.question, await this.lexicon(projectId), this.deps.decisions);
    const explicit = await this.resolveAnchors(projectId, input.anchors ?? []);
    const anchors = dedupeAnchors([...explicit, ...q.anchors, ...(await this.identifierAnchors(projectId, input.question))]);
    const history = input.history ?? q.history;
    const asOf = input.asOf ?? q.asOf;
    const tried: string[] = [];
    const scope: RankFilters = { ...input, history, ...(asOf ? { asOf } : {}) };
    const eligible = this.deps.readPage && !history && !q.history && !asOf && !input.viewer && input.sourceIds?.length === 1 &&
      /^[1-9]\d*$/.test(input.pageId ?? "") && (!input.kinds?.length || input.kinds.includes("page")) && !input.repos?.length && !input.anchors?.length;
    const read = async () => {
      if (!eligible || !this.deps.readPage || !deadline || deadline.aborted) return undefined;
      const signal = deadline;
      try {
        const response = await Promise.race([
          this.deps.readPage(projectId, { ...input, budgetTokens: budget }, signal),
          new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
        ]);
        if (response) return { ...response, retrieval: "live" as const, tried: [...tried, "direct page read", ...response.tried] };
      } catch {
        tried.push("direct page read unavailable");
        corrected = true;
      }
      return undefined;
    };
    let corrected = !!this.deps.directReadSignal;
    if (input.mode === "live") {
      return await read() ?? { queryId: newId("q"), status: "insufficient", retrieval: "unavailable", items: [], tried,
        suggestions: ["Live evidence unavailable for this scope. Use local_only for indexed evidence."],
        usedTokens: 0, budgetTokens: budget, truncated: false, query: { intent: q.intent, anchors: [], history, ...(asOf ? { asOf } : {}) } };
    }

    this.deps.directReadSignal?.throwIfAborted();
    const first = await this.rank(projectId, input.question, anchors, scope, tried);
    this.deps.directReadSignal?.throwIfAborted();
    let passing = await this.gate(withAnchorTerms(input.question, explicit), first);
    let ranked = first;
    if (!passing.length && eligible && (input.mode ?? "auto") === "auto") {
      const live = await read();
      if (live) return live;
      if (deadline?.aborted) corrected = true;
    }
    if (!corrected && passing.length < 2 && !(passing.length === 1 && input.pageId && passing[0]!.artifact.externalId === `page:${input.pageId}`)) {
      corrected = true;
      const widened = widenQuery(input.question, anchors);
      const second = await this.rank(projectId, widened, anchors, scope, tried);
      const passing2 = await this.gate(withAnchorTerms(input.question, explicit), second);
      if (passing2.length > passing.length) {
        passing = passing2;
        ranked = second;
      }
    }
    if (this.deps.verify && passing.length) {
      passing = await this.checkAgainstCode(projectId, passing, !!history, tried);
      // Check and retry: when everything at the top has drifted from the code, look again wider and
      // prefer results that still hold. Drifted results stay in the pack, flagged, below them.
      const head = passing.slice(0, 3);
      if (!corrected && head.length && head.every((c) => c.segment.verification === "drifted")) {
        const widened = widenQuery(input.question, anchors);
        const again = await this.gate(withAnchorTerms(input.question, explicit), await this.rank(projectId, widened, anchors, scope, tried));
        const checked = await this.checkAgainstCode(projectId, again.filter((c) => !passing.some((p) => p.segment.id === c.segment.id)), !!history, tried);
        const holding = checked.filter((c) => c.segment.verification !== "drifted");
        tried.push(holding.length ? `retried because the top results had drifted from the code; ${holding.length} found that still hold` : "retried because the top results had drifted from the code; nothing newer found");
        passing = [...holding, ...passing].sort((a, b) => b.score! - a.score!);
      }
    }
    const status: EvidencePack["status"] = passing.length === 0 ? "insufficient" : "ok";
    const packStart = this.deps.onStage && performance.now();
    const packed = await this.pack(projectId, passing, budget, scope);
    if (packStart !== undefined) this.deps.onStage?.("pack", performance.now() - packStart);
    const pack: EvidencePack = {
      retrieval: "local",
      queryId: newId("q"),
      status: packed.items.length ? status : "insufficient",
      items: packed.items,
      tried,
      suggestions: !packed.items.length && packed.truncated ? ["Increase the evidence budget."] : status === "insufficient" ? suggestions(q, anchors) : [],
      usedTokens: packed.used,
      budgetTokens: budget,
      truncated: packed.truncated,
      query: { intent: q.intent, anchors: anchors.map((a) => a.term), history, ...(asOf ? { asOf } : {}) },
    };
    await this.log(projectId, "ask_context", input.question, pack, ranked);
    return pack;
  }

  // ---------------------------------------------------------------------------
  // search_knowledge: hybrid search without the gate
  // ---------------------------------------------------------------------------

  async search(projectId: string, query: string, filters: RankFilters & { limit?: number; offset?: number; anchors?: string[] } = {}): Promise<{ queryId: string; items: EvidenceItem[]; nextOffset?: number }> {
    const q = await understandQuery(query, await this.lexicon(projectId));
    const anchors = dedupeAnchors([...(await this.resolveAnchors(projectId, filters.anchors ?? [])), ...q.anchors]);
    const ranked = await this.rank(projectId, query, anchors, { ...filters, history: filters.history ?? false }, []);
    const offset = filters.offset ?? 0;
    const limit = Math.min(filters.limit ?? 10, 50);
    const page = ranked.slice(offset, offset + limit);
    const items = await Promise.all(page.map((c) => this.item(projectId, c)));
    const queryId = newId("q");
    await this.deps.store.logQuery({ id: queryId, projectId, tool: "search_knowledge", query, at: now(), resultIds: items.map((i) => i.segmentId), features: featureLog(page) });
    return { queryId, items, ...(offset + limit < ranked.length ? { nextOffset: offset + limit } : {}) };
  }

  // ---------------------------------------------------------------------------
  // context_for_code
  // ---------------------------------------------------------------------------

  async forCode(projectId: string, target: { nodeId?: string; symbolKey?: string; repo?: string; path?: string }, opts: RankFilters & { budgetTokens?: number } = {}): Promise<EvidencePack & { symbols: string[] }> {
    const refs = await this.resolveCode(projectId, target);
    const budget = clampBudget(opts.budgetTokens);
    const tried = [`resolved ${refs.length} code symbol(s)`];
    if (!refs.length) {
      return { queryId: newId("q"), status: "insufficient", items: [], tried, suggestions: ["The symbol is not in the latest code scan. Check the id, or sync the repository."], usedTokens: 0, budgetTokens: budget, truncated: false, query: { intent: "how-it-works", anchors: [], history: !!opts.history }, symbols: [] };
    }
    const anchors: QueryAnchor[] = refs.map((r) => ({ id: r.id, type: "coderef", kind: r.kind, term: displayName(r), repo: r.repo }));
    const text = [...new Set(refs.slice(0, 5).map((r) => displayName(r)))].join(" ");
    const ranked = (await this.rank(projectId, text, anchors, { ...opts, history: opts.history ?? false }, tried, { graphOnly: true })).filter((c) => c.proximity > 0);
    const packed = await this.pack(projectId, ranked, budget, opts);
    const pack = {
      queryId: newId("q"),
      status: packed.items.length ? ("ok" as const) : ("insufficient" as const),
      items: packed.items,
      tried,
      suggestions: packed.items.length ? [] : [`Nothing in the knowledge graph links to ${text} yet. Try ask_context with the names around it.`],
      usedTokens: packed.used,
      budgetTokens: budget,
      truncated: packed.truncated,
      query: { intent: "how-it-works", anchors: anchors.map((a) => a.term), history: !!opts.history },
      symbols: refs.map((r) => r.symbolKey),
    };
    await this.log(projectId, "context_for_code", target.nodeId ?? target.symbolKey ?? `${target.repo}:${target.path}`, pack, ranked);
    return pack;
  }

  /** Code refs for a node id, symbol key or repo + path. A class brings its members along. */
  async resolveCode(projectId: string, t: { nodeId?: string; symbolKey?: string; repo?: string; path?: string }): Promise<CodeRef[]> {
    const { store } = this.deps;
    const all = (await store.listCodeRefs(projectId, t.repo)).filter((r) => r.exists);
    let roots: CodeRef[] = [];
    if (t.symbolKey) roots = all.filter((r) => r.symbolKey === t.symbolKey);
    if (!roots.length && t.nodeId) {
      const id = t.nodeId;
      const rest = id.slice(id.indexOf("::") + 2);
      roots = all.filter((r) => r.symbolKey === id || r.symbolKey === `${r.repo}::${rest}`);
      if (!roots.length) {
        // Kind labels may differ between graphs; match on fqn and member instead.
        try {
          const k = parseSymbolKey(`x::${rest}`);
          roots = all.filter((r) => {
            const rk = parseSymbolKey(r.symbolKey);
            return rk.fqn === k.fqn && (rk.member ?? "") === (k.member ?? "") && (!k.params || rk.params === k.params);
          });
        } catch {
          roots = [];
        }
      }
    }
    if (!roots.length && t.path) roots = all.filter((r) => r.path === t.path || (r.kind === "file" && r.fqn === t.path));
    const out = new Map(roots.map((r) => [r.id, r]));
    for (const r of roots) {
      if (r.kind === "method") {
        // A method also inherits what was said about its class.
        const parent = all.find((c) => c.kind !== "method" && c.fqn === r.fqn && c.repo === r.repo);
        if (parent) out.set(parent.id, parent);
      } else if (r.kind !== "file") {
        for (const m of all) if (m.repo === r.repo && m.symbolKey.startsWith(`${r.symbolKey.replace(/::(class|interface|enum)::/, "::method::")}::`)) out.set(m.id, m);
      }
    }
    return [...out.values()];
  }

  // ---------------------------------------------------------------------------
  // Shared pipeline
  // ---------------------------------------------------------------------------

  private async rank(projectId: string, text: string, anchors: QueryAnchor[], f: RankFilters, tried: string[], opts: { graphOnly?: boolean } = {}): Promise<Candidate[]> {
    const { store, embedder } = this.deps;
    const filter: SegmentFilter = {
      ...(f.kinds?.length ? { kinds: f.kinds } : {}),
      ...(f.repos?.length ? { repos: f.repos } : {}),
      ...(f.sourceIds?.length ? { sourceIds: f.sourceIds } : {}),
      ...(f.asOf ? { asOf: f.asOf } : {}),
      ...(f.history ? { includeHistory: true } : {}),
    };
    const describe = [f.kinds?.length ? `kinds ${f.kinds.join(",")}` : "", f.repos?.length ? `repos ${f.repos.join(",")}` : "", f.asOf ? `as of ${f.asOf}` : "", f.history ? "with history" : ""].filter(Boolean).join(", ");
    const ch = { text: true, vector: true, graph: true, rerank: true, ...this.deps.channels };
    const none = Promise.resolve([] as ScoredId[]);
    const recallStart = this.deps.onStage && performance.now();
    const graphP = ch.graph ? this.expand(projectId, anchors, filter) : Promise.resolve(new Map() as Awaited<ReturnType<Ranker["expand"]>>);
    if (ch.graph && recallStart !== undefined) void graphP.then(() => this.deps.onStage?.("graph", performance.now() - recallStart), () => undefined);
    const textP = opts.graphOnly || !ch.text ? none : store.textSearch(projectId, text, 100, filter);
    const vecP = opts.graphOnly || !ch.vector
      ? none
      : this.queryVector(projectId, text).then((vector) => store.vectorSearch(projectId, embedder.model, embedder.dimensions, vector, 100, filter));
    const [graph, full, dense] = await Promise.all([graphP, textP, vecP]);
    if (recallStart !== undefined) this.deps.onStage?.("recall", performance.now() - recallStart);
    const graphList = [...graph].sort((a, b) => b[1].proximity - a[1].proximity).slice(0, 100).map(([id, h]) => ({ id, score: h.proximity }));
    tried.push(`full-text "${text}" (${full.length} hits)${describe ? ` [${describe}]` : ""}`);
    if (!opts.graphOnly) tried.push(`semantic search (${dense.length} hits)`);
    if (anchors.length) tried.push(`graph links from ${anchors.slice(0, 6).map((a) => a.term).join(", ")} (${graphList.length} hits)`);

    const fused = reciprocalRankFusion({ text: full, vector: dense, graph: graphList }, 60, { graph: anchors.length ? 1.2 : 1 });
    if (!fused.length) return [];
    const maxFusion = fused[0]!.score;
    const segs = new Map<string, Segment>();
    const artifacts = new Map<string, Artifact>();
    const cands: Candidate[] = [];
    for (const [index, x] of fused.entries()) {
      if (cands.length >= 80) break;
      if (index % 80 === 0) {
        segs.clear();
        const ids = new Set<string>();
        for (const segment of await store.getSegments(fused.slice(index, index + 80).map((hit) => hit.id))) {
          if (segment.projectId !== projectId || !segmentMatches(segment, filter)) continue;
          segs.set(segment.id, segment);
          if (!artifacts.has(segment.artifactId)) ids.add(segment.artifactId);
        }
        if (ids.size) for (const artifact of await store.getArtifacts([...ids])) artifacts.set(artifact.id, artifact);
      }
      const s = segs.get(x.id);
      if (!s) continue;
      const a = artifacts.get(s.artifactId);
      if (!a || a.projectId !== projectId || !canSee(a, f.viewer)) continue;
      if (f.pageId !== undefined && (a.kind !== "page" || a.externalId !== `page:${f.pageId}`)) continue;
      const why = [...(graph.get(s.id)?.why ?? [])];
      if (x.ranks["text"]) why.push("full-text match");
      if (x.ranks["vector"] && x.ranks["vector"] <= 10) why.push("close in meaning");
      cands.push({ segment: s, artifact: a, fusion: x.score / maxFusion, proximity: graph.get(s.id)?.proximity ?? 0, why });
    }
    const unique = collapseDuplicates(cands).slice(0, 50);
    if (!unique.length) return [];
    const rerankStart = this.deps.onStage && performance.now();
    this.deps.directReadSignal?.throwIfAborted();
    const scores = ch.rerank ? await this.deps.reranker.rerank(withAnchorTerms(text, anchors), unique.map((c) => c.segment.embedText)) : unique.map((c) => c.fusion);
    if (ch.rerank && rerankStart !== undefined) this.deps.onStage?.("rerank", performance.now() - rerankStart);
    const t = this.now();
    for (let i = 0; i < unique.length; i++) {
      const c = unique[i]!;
      const s = c.segment;
      c.rerank = scores[i] ?? 0;
      c.features = {
        rerank: c.rerank,
        fusion: c.fusion,
        freshness: freshness(s.kind, c.artifact.updatedAt ?? s.validFrom, t, !!f.history),
        authority: s.authority,
        proximity: c.proximity,
        popularity: Math.min(1, Math.log1p(s.priors?.popularity ?? 0) / Math.log(50)),
        verified: verifiedBoost(s),
        status: statusPenalty(s, !!f.history),
      };
      c.score = combine(c.features, this.weights(projectId));
    }
    return unique.sort((a, b) => b.score! - a.score!);
  }

  /**
   * One or two hops from anchors. Hop 1: segments and artifacts that mention, change, review or
   * reference an anchor. Hop 2: artifacts linked from those (the PR's ticket, the ticket's pages).
   */
  private async expand(projectId: string, anchors: QueryAnchor[], filter: SegmentFilter): Promise<Map<string, GraphHit>> {
    const hits = new Map<string, GraphHit>();
    if (!anchors.length) return hits;
    const { store } = this.deps;
    const termOf = new Map(anchors.map((a) => [a.id, a.term]));
    const ambiguity = new Map<string, number>();
    for (const a of anchors) ambiguity.set(a.term, (ambiguity.get(a.term) ?? 0) + 1);
    const add = (id: string, proximity: number, why: string) => {
      const h = hits.get(id) ?? { proximity: 0, why: [] };
      h.proximity = Math.max(h.proximity, proximity);
      if (!h.why.includes(why) && h.why.length < 4) h.why.push(why);
      hits.set(id, h);
    };
    // Structural spread: a class anchor also reaches what names its methods, and a method anchor what
    // names its class, each more weakly than a direct mention.
    const spread = new Map<string, number>();
    const refs = await this.allRefs(projectId);
    for (const a of anchors) {
      const r = refs.get(a.id);
      if (!r) continue;
      if (r.kind === "method") {
        for (const [id, c] of refs) if (c.kind !== "method" && c.kind !== "file" && c.repo === r.repo && c.fqn === r.fqn && !termOf.has(id)) {
          spread.set(id, 0.6);
          termOf.set(id, a.term);
        }
      } else if (r.kind !== "file") {
        for (const [id, m] of refs) if (m.kind === "method" && m.repo === r.repo && m.fqn === r.fqn && !termOf.has(id)) {
          spread.set(id, 0.7);
          termOf.set(id, a.term);
        }
      }
    }
    const hop1 = (await store.linksTo([...anchors.map((a) => a.id), ...spread.keys()], HOP1_TYPES)).filter((l) => !l.rejected);
    const artifactHits = new Map<string, { proximity: number; why: string }>();
    const decisionHits = new Map<string, { proximity: number; term: string }>();
    for (const l of hop1) {
      const term = termOf.get(l.to) ?? l.to;
      const p = (l.confidence * (spread.get(l.to) ?? 1)) / Math.max(1, ambiguity.get(term) ?? 1);
      const why = `${VERB[l.type] ?? l.type.toLowerCase()} ${term}${l.method === "semantic" ? " (suggested)" : ""}`;
      if (l.from.startsWith("seg_")) add(l.from, p, why);
      else if (l.from.startsWith("art_")) artifactHits.set(l.from, { proximity: Math.max(p * 0.9, artifactHits.get(l.from)?.proximity ?? 0), why });
      else if (l.from.startsWith("dec_")) decisionHits.set(l.from, { proximity: Math.max(p, decisionHits.get(l.from)?.proximity ?? 0), term });
    }
    // Current decisions in scope reach the segments that state them; superseded ones only for history.
    for (const [id, h] of decisionHits) {
      const d = await store.getDecision(id);
      if (!d || (!filter.includeHistory && (d.status !== "accepted" || d.validTo !== FOREVER))) continue;
      for (const l of await store.linksFrom([id], ["EVIDENCED_BY"])) if (l.to.startsWith("seg_")) add(l.to, h.proximity * 0.95, `decision about ${h.term}`);
    }
    // Hop 2: artifacts that the hop-1 artifacts link to (tickets, pages, commits of a PR).
    const hop1Artifacts = new Set<string>(artifactHits.keys());
    const hop1Segments = [...hits.keys()].slice(0, 200);
    for (const s of await store.getSegments(hop1Segments)) hop1Artifacts.add(s.artifactId);
    const out = (await store.linksFrom([...hop1Artifacts, ...hop1Segments], ["LINKS_TO", "REFERENCES_TICKET"])).filter((l) => !l.rejected);
    const ticketTargets = out.filter((l) => !l.to.startsWith("art_")).map((l) => l.to);
    const describes = ticketTargets.length ? await store.linksTo(ticketTargets, ["DESCRIBES"]) : [];
    for (const l of out) if (l.to.startsWith("art_") && !artifactHits.has(l.to)) artifactHits.set(l.to, { proximity: 0.45, why: "linked from a related item" });
    for (const l of describes) if (!artifactHits.has(l.from)) artifactHits.set(l.from, { proximity: 0.5, why: `ticket ${l.evidence ?? ""} of a related item`.replace("  ", " ") });
    // Expand artifacts to their leading segments.
    // Sections of a document that names the anchor are about it too, more weakly than the naming section.
    const sectionHits = new Map<string, { proximity: number; why: string }>();
    for (const s of await store.getSegments(hop1Segments)) {
      const h = hits.get(s.id)!;
      const cur = sectionHits.get(s.artifactId);
      if (!cur || h.proximity > cur.proximity) sectionHits.set(s.artifactId, { proximity: h.proximity, why: `same document as ${h.why[0] ?? "a linked section"}` });
    }
    for (const [artifactId, h] of [...sectionHits].slice(0, 60)) {
      if (artifactHits.has(artifactId)) continue;
      const segs = (await store.listSegmentsByArtifact(artifactId, !!filter.includeHistory)).filter((s) => segmentMatches(s, filter));
      for (const s of segs.slice(0, 12)) if (!hits.has(s.id)) add(s.id, h.proximity * 0.6, h.why);
    }
    for (const [artifactId, h] of [...artifactHits].slice(0, 60)) {
      const segs = (await store.listSegmentsByArtifact(artifactId, !!filter.includeHistory)).filter((s) => segmentMatches(s, filter)).sort((a, b) => a.ordinal - b.ordinal);
      segs.slice(0, 4).forEach((s, i) => add(s.id, h.proximity * (1 - i * 0.1), h.why));
    }
    return hits;
  }

  /** Verify the head of the results against code within the time budget, then re-score and re-sort. */
  private async checkAgainstCode(projectId: string, ranked: Candidate[], history: boolean, tried: string[]): Promise<Candidate[]> {
    const top = this.deps.verifyTop ?? 6;
    const head = ranked.slice(0, top).filter((c) => c.artifact.kind !== "commit" && c.artifact.kind !== "review-thread");
    if (!head.length) return ranked;
    const deadline = Date.now() + (this.deps.verifyBudgetMs ?? 1500);
    let results: Awaited<ReturnType<NonNullable<RankerDeps["verify"]>>> = [];
    try {
      results = await this.deps.verify!(projectId, head.map((c) => c.segment.id), deadline);
    } catch {
      tried.push("code check failed; results are not verified");
      return ranked;
    }
    const by = new Map(results.map((r) => [r.segmentId, r]));
    let drifted = 0;
    for (const c of ranked) {
      const r = by.get(c.segment.id);
      if (!r) continue;
      c.segment = { ...c.segment, verification: r.state, ...(r.commit ? { verifiedAt: r.commit } : {}) };
      if (r.state === "drifted") drifted++;
      if (c.features) {
        c.features = { ...c.features, verified: verifiedBoost(c.segment), status: statusPenalty(c.segment, history) };
        c.score = combine(c.features, this.weights(projectId));
      }
    }
    if (results.length) tried.push(`checked ${results.length} results against the code${drifted ? `, ${drifted} had drifted` : ""}`);
    return [...ranked].sort((a, b) => b.score! - a.score!);
  }

  /** Cheap relevance gate on the top results. Keeps only what passes; never pads with weak hits. */
  private async gate(question: string, ranked: Candidate[], top = 10): Promise<Candidate[]> {
    const gateStart = this.deps.onStage && performance.now();
    const head = ranked.slice(0, top);
    if (!head.length) return [];
    let pass: boolean[];
    if (this.deps.decisions) {
      // A strong rerank score passes anyway, so only the rest is worth a model call.
      pass = head.map((c) => (c.rerank ?? 0) >= 0.7);
      const ask = head.flatMap((c, i) => (pass[i] ? [] : [i]));
      if (ask.length) {
        const p = await this.deps.decisions.yesNo(`Does this passage help answer the question: ${question}`, ask.map((i) => head[i]!.segment.embedText));
        ask.forEach((i, k) => (pass[i] = (p[k] ?? 0) >= 0.5));
      }
    } else pass = head.map((c) => (c.rerank ?? 0) >= 0.3);
    const kept = head.filter((_, i) => pass[i]);
    // Past the gated head, keep further results that score at least as well as the weakest passing one.
    const floor = kept.length ? Math.min(...kept.map((c) => c.score!)) : Infinity;
    if (gateStart !== undefined) this.deps.onStage?.("gate", performance.now() - gateStart);
    return [...kept, ...ranked.slice(top).filter((c) => c.score! >= floor)];
  }

  /** Spread across artifacts (MMR), fit the budget, add a neighbour to very short segments. */
  private async pack(projectId: string, ranked: Candidate[], budget: number, scope: RankFilters): Promise<{ items: EvidenceItem[]; used: number; truncated: boolean }> {
    const filter: SegmentFilter = { ...scope, ...(scope.history ? { includeHistory: true } : {}) };
    const chosen: Candidate[] = [];
    const pool = [...ranked];
    const sh = new Map(pool.map((c) => [c.segment.id, shingles(c.segment.text)]));
    let used = 0;
    let truncated = false;
    while (pool.length) {
      let best = -1;
      let bestScore = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i]!;
        const sameArtifact = chosen.filter((x) => x.artifact.id === c.artifact.id).length;
        const sim = chosen.reduce((m, x) => Math.max(m, jaccard(sh.get(x.segment.id)!, sh.get(c.segment.id)!)), 0);
        const mmr = 0.75 * c.score! - 0.25 * Math.max(sim, Math.min(1, sameArtifact * 0.35));
        if (mmr > bestScore) {
          bestScore = mmr;
          best = i;
        }
      }
      const c = pool.splice(best, 1)[0]!;
      const cost = c.segment.tokenCount + 30;
      if (used + cost > budget) {
        truncated = true;
        continue;
      }
      chosen.push(c);
      used += cost;
      if (chosen.length >= 25) {
        truncated = truncated || pool.length > 0;
        break;
      }
    }
    const items: EvidenceItem[] = [];
    for (const c of chosen) {
      const item = await this.item(projectId, c);
      if (c.segment.tokenCount < 60 && used < budget) {
        const next = (await this.deps.store.linksFrom([c.segment.id], ["NEXT"]))[0];
        const [n] = next ? await this.deps.store.getSegments([next.to]) : [];
        if (n && !next?.rejected && n.projectId === projectId && n.artifactId === c.segment.artifactId && n.sourceId === c.segment.sourceId &&
            segmentMatches(n, filter) && used + n.tokenCount <= budget && !chosen.some((x) => x.segment.id === n.id)) {
          item.context = { after: n.text };
          used += n.tokenCount;
        }
      }
      items.push(item);
    }
    return { items, used, truncated };
  }

  private async item(projectId: string, c: Candidate): Promise<EvidenceItem> {
    const s = c.segment;
    const a = c.artifact;
    const code = (await this.deps.store.linksFrom([s.id], ["MENTIONS", "CHANGES", "REVIEWS"])).filter((l) => l.to.startsWith("cr_") && !l.rejected);
    let needsVerification = false;
    const missing: string[] = [];
    let mentions: CodeMention[] = [];
    if (code.length) {
      const refs = await this.refsById(projectId, code);
      mentions = [...new Map(refs.map((r) => [r.symbolKey, codeMention(r)])).values()].slice(0, 12);
      for (const r of refs) {
        if (!r.exists) missing.push(r.symbolKey);
        else if (s.verification !== "verified" || (r.lastSeenCommit && s.verifiedAt && s.verifiedAt !== r.lastSeenCommit)) needsVerification = needsVerification || (a.kind !== "commit" && a.kind !== "review-thread");
      }
    }
    if (s.verification === "drifted") needsVerification = true;
    return {
      segmentId: s.id,
      artifactId: a.id,
      title: a.title,
      kind: a.kind,
      ...(a.url ? { url: a.url } : {}),
      ...(s.repo ?? a.repo ? { repo: s.repo ?? a.repo } : {}),
      locator: s.locator,
      citation: citation(a, s),
      text: s.text,
      validFrom: s.validFrom,
      ...(a.updatedAt ? { updatedAt: a.updatedAt } : {}),
      authority: s.authority,
      status: s.status,
      verification: s.verification,
      needsVerification: needsVerification || missing.length > 0,
      ...(missing.length ? { missingSymbols: missing } : {}),
      ...(mentions.length ? { code: mentions } : {}),
      why: c.why.length ? c.why : ["ranked by relevance"],
      score: round(c.score ?? 0),
      features: roundFeatures(c.features),
    };
  }

  private refCache = new Map<string, { at: number; byId: Map<string, CodeRef> }>();
  private async allRefs(projectId: string): Promise<Map<string, CodeRef>> {
    let hit = this.refCache.get(projectId);
    if (!hit || this.now() - hit.at > 30_000) {
      const refs = await this.deps.store.listCodeRefs(projectId);
      hit = { at: this.now(), byId: new Map(refs.map((r) => [codeRefId(projectId, r.symbolKey), r])) };
      this.refCache.set(projectId, hit);
    }
    return hit.byId;
  }

  private async refsById(projectId: string, links: Link[]): Promise<CodeRef[]> {
    const byId = await this.allRefs(projectId);
    return links.map((l) => byId.get(l.to)).filter((r): r is CodeRef => !!r);
  }

  /**
   * Identifiers typed in a question (camelCase or snake_case) are a strong signal even where the
   * document lexicon leaves bare method names out as too ambiguous, so match them to members here.
   */
  private async identifierAnchors(projectId: string, text: string): Promise<QueryAnchor[]> {
    const idents = new Set(text.match(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[a-z][a-z0-9]*_[a-z0-9_]+)\b/g) ?? []);
    if (!idents.size) return [];
    const refs = await this.allRefs(projectId);
    const out: QueryAnchor[] = [];
    for (const r of refs.values()) {
      if (!r.exists || r.kind !== "method") continue;
      const member = parseSymbolKey(r.symbolKey).member;
      if (member && idents.has(member)) out.push({ id: r.id, type: "coderef", kind: r.kind, term: displayName(r), repo: r.repo });
    }
    return out;
  }

  private async resolveAnchors(projectId: string, anchors: string[]): Promise<QueryAnchor[]> {
    if (!anchors.length) return [];
    const out: QueryAnchor[] = [];
    const entities = await this.deps.store.listEntities(projectId);
    for (const raw of anchors) {
      const a = raw.trim();
      if (!a) continue;
      const ent = entities.find((e) => e.id === a || e.key === a || e.key.toLowerCase() === a.toLowerCase());
      if (ent) {
        out.push({ id: ent.id, type: "entity", kind: ent.kind, term: ent.key });
        continue;
      }
      const refs = a.includes("::") ? await this.resolveCode(projectId, a.split("::").length >= 3 && !/^[a-z0-9]{8,}-/.test(a) ? { symbolKey: a, nodeId: a } : { nodeId: a }) : [];
      for (const r of refs) out.push({ id: r.id, type: "coderef", kind: r.kind, term: displayName(r), repo: r.repo });
    }
    return out;
  }

  private async log(projectId: string, tool: string, query: string, pack: EvidencePack, ranked: Candidate[]): Promise<void> {
    const ids = new Set(pack.items.map((i) => i.segmentId));
    await this.deps.store.logQuery({ id: pack.queryId, projectId, tool, query, at: now(), resultIds: pack.items.map((i) => i.segmentId), features: featureLog(ranked.filter((c) => ids.has(c.segment.id) || ranked.indexOf(c) < 30)) });
  }
}

function clampBudget(b: number | undefined): number {
  return Math.max(0, Math.min(Math.floor(b ?? 3000), 20_000));
}

function dedupeAnchors(a: QueryAnchor[]): QueryAnchor[] {
  const seen = new Map<string, QueryAnchor>();
  for (const x of a) if (!seen.has(x.id)) seen.set(x.id, x);
  return [...seen.values()];
}

/** Near-duplicates collapse to the newest copy. */
function collapseDuplicates(cands: Candidate[]): Candidate[] {
  const kept: Array<{ c: Candidate; sh: Set<string> }> = [];
  for (const c of cands) {
    const sh = shingles(c.segment.text);
    const dup = kept.find((k) => k.c.artifact.id !== c.artifact.id && jaccard(k.sh, sh) >= 0.85);
    if (!dup) {
      kept.push({ c, sh });
      continue;
    }
    const newer = (c.artifact.updatedAt ?? c.segment.validFrom) > (dup.c.artifact.updatedAt ?? dup.c.segment.validFrom);
    if (newer) {
      c.fusion = Math.max(c.fusion, dup.c.fusion);
      c.proximity = Math.max(c.proximity, dup.c.proximity);
      c.why = [...new Set([...c.why, ...dup.c.why, "newest of near-identical copies"])];
      dup.c = c;
      dup.sh = sh;
    }
  }
  return kept.map((k) => k.c);
}

function widenQuery(q: string, anchors: QueryAnchor[]): string {
  const extra = new Set<string>();
  for (const a of anchors) {
    extra.add(a.term);
    if (a.type === "coderef" && a.term.includes(".")) extra.add(a.term.split(".").pop()!);
  }
  return [q, ...extra].join(" ");
}

function suggestions(q: UnderstoodQuery, anchors: QueryAnchor[]): string[] {
  const out: string[] = [];
  if (!anchors.length) out.push("Name a class, service, endpoint or ticket key, or pass a code-graph node id as an anchor.");
  if (q.ambiguous.length) out.push(`These names match several symbols: ${q.ambiguous.join(", ")}. Pass the exact node id to narrow it.`);
  if (!q.history) out.push("If this is about how things used to be, ask with history: true.");
  out.push("Read the code with the code-graph tools; the knowledge layer may not cover this yet.");
  return out;
}

/** A code ref as shown to people and agents: its short name and where it sits. */
export function codeMention(r: CodeRef): CodeMention {
  return {
    symbolKey: r.symbolKey,
    name: displayName(r),
    kind: r.kind,
    repo: r.repo,
    ...(r.path ? { path: r.path } : {}),
    ...(r.lineStart ? { line: r.lineStart } : {}),
    exists: r.exists,
  };
}

function displayName(r: CodeRef): string {
  const k = parseSymbolKey(r.symbolKey);
  const cls = k.fqn.split(".").pop() ?? k.fqn;
  return k.member ? `${cls}.${k.member}` : r.kind === "file" ? k.fqn : cls;
}

function citation(a: Artifact, s: Segment): string {
  const where: string[] = [];
  if (s.locator.headingPath?.length) where.push(s.locator.headingPath.join(" > "));
  if (s.locator.path) where.push(`${s.locator.path}${s.locator.lineStart ? `:${s.locator.lineStart}` : ""}`);
  if (s.locator.timeStart !== undefined) {
    const t = s.locator.timeEnd !== undefined && s.locator.timeEnd !== s.locator.timeStart ? `${fmtTime(s.locator.timeStart)}-${fmtTime(s.locator.timeEnd)}` : fmtTime(s.locator.timeStart);
    // Media headings already carry the time ("Transcript > 1:15-2:05").
    if (!where.some((w) => w.includes(t))) where.push(t);
  }
  if (s.locator.page) where.push(`page ${s.locator.page}`);
  // A recording's link opens at the moment cited (media fragment), when the link is a plain web address.
  const url = a.url && s.locator.timeStart !== undefined && /^https?:\/\//.test(a.url) && !a.url.includes("#") ? `${a.url}#t=${Math.floor(s.locator.timeStart)}` : a.url;
  return `${a.title}${where.length ? ` (${where.join(", ")})` : ""}${url ? ` ${url}` : ""}`;
}

function fmtTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = String(Math.floor(sec % 60)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

const round = (x: number) => Math.round(x * 1000) / 1000;
function roundFeatures(f: Features | undefined): Features {
  const z: Features = { rerank: 0, fusion: 0, freshness: 0, authority: 0, proximity: 0, popularity: 0, verified: 0, status: 0 };
  if (!f) return z;
  for (const k of Object.keys(z) as Array<keyof Features>) z[k] = round(f[k]);
  return z;
}

function featureLog(cands: Candidate[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const c of cands) if (c.features) out[c.segment.id] = { ...c.features };
  return out;
}

/**
 * A question like "why was this changed?" means nothing without the code it was asked about, so name
 * the anchors that the question does not already name before judging relevance.
 */
export function withAnchorTerms(text: string, anchors: Array<{ term: string }>): string {
  const lower = text.toLowerCase();
  const missing = [...new Set(anchors.map((a) => a.term))].filter((t) => t && !lower.includes(t.toLowerCase())).slice(0, 6);
  return missing.length ? `${text} (about ${missing.join(", ")})` : text;
}
