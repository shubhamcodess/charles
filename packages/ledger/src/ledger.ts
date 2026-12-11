import { FOREVER, InputError, NotFoundError, now, sha256, stableId, type Decision, type DecisionOrigin, type DecisionStatus, type Instant, type Link, type Viewer } from "@kg/core";
import { VisibilityCheck } from "./access.js";
import type { Embedder } from "@kg/inference";
import { cosine, type KnowledgeStore } from "@kg/store";
import { loadLexicon, type LexiconEntry } from "@kg/linking";
import type { Ranker } from "@kg/ranking";
import { resolveScope } from "./scope.js";

/**
 * The decision ledger (D-081). No model reads documents to find decisions or decides which one
 * replaced which. Decisions enter only when a person or an agent records them; one replaces another
 * only when the recorder says so. For everything else the ledger serves a dated timeline of the
 * passages about a question, and the calling agent works out what was decided and what holds now.
 */
export interface LedgerOptions {
  /** Source-pack wording that marks a passage as stating a decision ("we decided", "Decision:"). */
  hints?: RegExp[];
  clock?: () => Instant;
}

export interface RecordInput {
  statement: string;
  author: string;
  origin?: DecisionOrigin;
  rationale?: string;
  scope?: string[];
  /** Segment ids the decision rests on. */
  evidence?: string[];
  decidedAt?: Instant;
  status?: Extract<DecisionStatus, "accepted" | "proposed">;
  alternatives?: string[];
  deciders?: string[];
  /** Recorded decisions this one replaces, as the recorder states. */
  supersedes?: string[];
}

export interface LandResult {
  decision: Decision;
  /** Older decisions this one replaced. */
  superseded: string[];
}

export interface TimelineInput {
  /** What the decision is about, in plain words. */
  query?: string;
  /** Services, classes, tickets or other names it covers. */
  scope?: string[];
  /** Leave out what was written after this date. */
  asOf?: Instant;
  /** Most passages to return (recorded decisions come on top). */
  limit?: number;
  /** Central mode: only what the viewer may read. */
  viewer?: Viewer;
}

export interface DecisionTimelineEntry {
  /** When the passage was written (its version's date) or the decision was taken. */
  at: Instant;
  type: "passage" | "recorded";
  /** seg_... for a passage, dec_... for a recorded decision. */
  id: string;
  artifactId?: string;
  kind: string;
  title: string;
  citation?: string;
  url?: string;
  text: string;
  authority: number;
  authors: string[];
  /** The passage uses decision wording from a source pack, or comes from an ADR or decision record. */
  decisionWording: boolean;
  /** Passages: when a later version of the same document replaced this text. */
  replacedAt?: Instant;
  /** Recorded decisions: status, and what replaced it or what it replaced. */
  status?: DecisionStatus;
  supersededBy?: string;
  supersedes?: string[];
  /** Search relevance of a passage (0 to 1); recorded decisions carry their similarity to the query. */
  relevance: number;
}

export interface DecisionTimeline {
  query: string;
  /** Oldest first. */
  entries: DecisionTimelineEntry[];
}

const DECISION_KINDS = new Set(["adr", "decision-record"]);
/** Text read off pictures and screens rarely states a decision; what was said in a meeting often does (D-070). */
const PICTURE_MODALITIES = new Set(["image", "frame"]);

export class Ledger {
  private readonly vectors = new Map<string, number[]>();

  constructor(
    private readonly store: KnowledgeStore,
    private readonly embedder: Embedder,
    private readonly o: LedgerOptions = {},
  ) {}

  private now(): Instant {
    return this.o.clock?.() ?? now();
  }

  /** Does this text use decision wording from the packs? A plain pattern match, never a model. */
  decisionWording(text: string, kind?: string): boolean {
    return (kind !== undefined && DECISION_KINDS.has(kind)) || (this.o.hints ?? []).some((h) => h.test(text));
  }

  /** A decision from a person or an agent (after the user confirmed it). */
  async record(projectId: string, input: RecordInput): Promise<LandResult> {
    if (!input.statement?.trim()) throw new InputError("a decision needs a statement");
    const replaced = await Promise.all((input.supersedes ?? []).map((id) => this.store.getDecision(id)));
    const missing = (input.supersedes ?? []).filter((_, i) => replaced[i]?.projectId !== projectId);
    if (missing.length) throw new NotFoundError("decision", missing.join(", "));
    const lexicon = await loadLexicon(this.store, projectId);
    const { scope, targets } = resolveScope(input.scope ?? [], input.statement, lexicon);
    const at = this.now();
    const decidedAt = input.decidedAt ?? at;
    const d: Decision = {
      id: stableId("dec", projectId, "recorded", sha256(`${input.statement}\u0000${input.author}\u0000${decidedAt}`)),
      projectId, statement: input.statement.trim(), scope, status: input.status ?? "accepted", decidedAt,
      deciders: input.deciders?.length ? input.deciders : [input.author], author: input.author,
      authority: 0.9, confidence: 1, origin: input.origin ?? "human", evidence: input.evidence ?? [],
      validFrom: decidedAt, validTo: FOREVER, recordedAt: at, recordEnd: FOREVER,
      ...(input.rationale ? { rationale: input.rationale } : {}),
      ...(input.alternatives?.length ? { alternatives: input.alternatives } : {}),
    };
    return this.land(d, targets, input.supersedes ?? []);
  }

  /** Write a decision with its links and apply the supersessions its recorder named. */
  private async land(d: Decision, targets: LexiconEntry[], supersedes: string[]): Promise<LandResult> {
    await this.store.upsertDecision(d);
    const at = this.now();
    const links: Link[] = [
      ...d.evidence.map((seg) => link(d.projectId, "EVIDENCED_BY", d.id, seg, "manual", 1, at)),
      ...targets.map((t) => link(d.projectId, "AFFECTS", d.id, t.targetId, "lexicon", t.weight, at, t.term)),
    ];
    if (links.length) await this.store.upsertLinks(links);
    const out: LandResult = { decision: d, superseded: [] };
    if (d.status !== "accepted") return out;
    for (const older of supersedes) {
      await this.supersede(d.id, older);
      out.superseded.push(older);
    }
    out.decision = (await this.store.getDecision(d.id)) ?? d;
    return out;
  }

  /** Mark `olderId` superseded by `newerId`: its validity ends when the newer one was decided. */
  async supersede(newerId: string, olderId: string): Promise<void> {
    const [newer, older] = await Promise.all([this.store.getDecision(newerId), this.store.getDecision(olderId)]);
    if (!newer || !older) throw new NotFoundError("decision", newer ? olderId : newerId);
    await this.store.upsertDecision({ ...older, status: "superseded", supersededBy: newer.id, validTo: newer.decidedAt < older.validTo ? newer.decidedAt : older.validTo });
    await this.store.upsertLinks([{ ...link(newer.projectId, "SUPERSEDES", newer.id, older.id, "manual", 1, this.now(), "stated by the recorder"), props: { state: "applied" } }]);
    await this.markEvidence(older.evidence, true);
    await this.rechain(newer.id);
  }

  /**
   * Keep a chain linear in decision time when supersessions are recorded out of order: each decision
   * is superseded by the next one in time, so a revert brings back only the decision just before (D-053).
   */
  private async rechain(startId: string): Promise<void> {
    const members = new Map<string, Decision>();
    const applied = new Map<string, Link>();
    const queue = [startId];
    while (queue.length && members.size < 100) {
      const id = queue.shift()!;
      if (members.has(id)) continue;
      const d = await this.store.getDecision(id);
      if (!d || d.status === "reverted" || d.status === "rejected") continue;
      members.set(id, d);
      for (const l of [...(await this.store.linksFrom([id], ["SUPERSEDES"])), ...(await this.store.linksTo([id], ["SUPERSEDES"]))]) {
        if (l.rejected || l.props?.["state"] !== "applied") continue;
        applied.set(l.id, l);
        queue.push(l.from === id ? l.to : l.from);
      }
    }
    if (members.size < 3) return;
    const order = [...members.values()].sort((a, b) => a.decidedAt.localeCompare(b.decidedAt) || a.id.localeCompare(b.id));
    const steps = new Set(order.slice(1).map((d, i) => `${d.id}>${order[i]!.id}`));
    const folded = [...applied.values()].filter((l) => !steps.has(`${l.from}>${l.to}`)).map((l) => ({ ...l, props: { ...(l.props ?? {}), state: "folded" } }));
    if (folded.length) await this.store.upsertLinks(folded);
    const at = this.now();
    for (let i = 0; i < order.length - 1; i++) {
      const older = order[i]!;
      const newer = order[i + 1]!;
      if (older.status !== "superseded" || older.supersededBy !== newer.id || older.validTo !== newer.decidedAt) {
        await this.store.upsertDecision({ ...older, status: "superseded", supersededBy: newer.id, validTo: newer.decidedAt });
      }
      if (![...applied.values()].some((l) => l.from === newer.id && l.to === older.id)) {
        await this.store.upsertLinks([{ ...link(older.projectId, "SUPERSEDES", newer.id, older.id, "manual", 1, at, "chain order"), props: { state: "applied" } }]);
      }
    }
  }

  /** A decision was undone. If it had replaced another, that one is in force again. */
  async revert(decisionId: string, evidence?: string): Promise<Decision> {
    const d = await this.store.getDecision(decisionId);
    if (!d) throw new NotFoundError("decision", decisionId);
    const at = this.now();
    const reverted: Decision = { ...d, status: "reverted", validTo: at < d.validTo ? at : d.validTo, evidence: evidence ? [...new Set([...d.evidence, evidence])] : d.evidence };
    await this.store.upsertDecision(reverted);
    await this.markEvidence(d.evidence, true);
    for (const l of await this.store.linksFrom([d.id], ["SUPERSEDES"])) {
      if (l.rejected || l.props?.["state"] !== "applied") continue;
      const older = await this.store.getDecision(l.to);
      if (older?.status === "superseded" && older.supersededBy === d.id) {
        const { supersededBy: _drop, ...rest } = older;
        await this.store.upsertDecision({ ...rest, status: "accepted", validTo: FOREVER });
        await this.markEvidence(older.evidence, false);
      }
      await this.store.upsertLinks([{ ...l, rejected: true, props: { ...(l.props ?? {}), state: "reverted" } }]);
    }
    return reverted;
  }

  /** Confirm or reject a proposed decision (an answer in the channel). */
  async confirm(decisionId: string, yes: boolean, author: string): Promise<LandResult | undefined> {
    const d = await this.store.getDecision(decisionId);
    if (!d) return undefined;
    if (!yes) {
      const rejected: Decision = { ...d, status: "rejected", validTo: this.now() };
      await this.store.upsertDecision(rejected);
      return { decision: rejected, superseded: [] };
    }
    const confirmed: Decision = { ...d, status: "accepted", confidence: 1, deciders: [...new Set([...d.deciders, author])] };
    await this.store.upsertDecision(confirmed);
    return { decision: confirmed, superseded: [] };
  }

  /**
   * Dated timeline for a question: the passages it finds across every version of every source
   * (edited pages keep their older text, marked with when it was replaced) and the recorded decisions
   * on the same subject, oldest first. It says what was written when and by whom; it does not say
   * which decision holds. That judgement is the calling agent's.
   */
  async timeline(ranker: Ranker, projectId: string, input: TimelineInput): Promise<DecisionTimeline> {
    const query = [input.query?.trim(), ...(input.scope ?? [])].filter(Boolean).join(" ").trim();
    if (!query) throw new InputError("pass a query or a scope");
    const limit = input.limit ?? 20;
    const found = await ranker.search(projectId, query, { history: true, limit, ...(input.viewer ? { viewer: input.viewer } : {}) });
    const segs = new Map((await this.store.getSegments(found.items.map((i) => i.segmentId))).map((s) => [s.id, s]));
    const entries: DecisionTimelineEntry[] = [];
    for (const it of found.items) {
      const seg = segs.get(it.segmentId);
      const at = it.validFrom;
      if (input.asOf && at > input.asOf) continue;
      const art = await this.store.getArtifact(it.artifactId);
      entries.push({
        at, type: "passage", id: it.segmentId, artifactId: it.artifactId, kind: it.kind, title: it.title, citation: it.citation,
        ...(it.url ? { url: it.url } : {}), text: it.text, authority: it.authority, authors: art?.authors ?? [],
        decisionWording: !PICTURE_MODALITIES.has(seg?.modality ?? "text") && this.decisionWording(it.text, it.kind),
        ...(seg && seg.validTo !== FOREVER ? { replacedAt: seg.validTo } : {}),
        relevance: round(it.score),
      });
    }
    entries.push(...(await this.recordedFor(projectId, query, input)));
    entries.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    return { query, entries };
  }

  /** Recorded decisions on the same subject: those whose scope overlaps, else the closest few. */
  private async recordedFor(projectId: string, query: string, input: TimelineInput): Promise<DecisionTimelineEntry[]> {
    const all = await this.store.listDecisions(projectId, {});
    if (!all.length) return [];
    const vis = new VisibilityCheck(this.store, input.viewer);
    const want = new Set((input.scope ?? []).map((s) => s.toLowerCase()));
    const [q] = await this.embedder.embed([{ text: query }], "query");
    const scored: Array<{ d: Decision; sim: number; overlap: boolean }> = [];
    for (const raw of all) {
      if (input.asOf && raw.decidedAt > input.asOf) continue;
      const d = await vis.decision(raw);
      if (!d) continue;
      scored.push({ d, sim: cosine(q!, await this.vector(d)), overlap: d.scope.some((s) => want.has(s.toLowerCase())) });
    }
    const pick = [...scored.filter((x) => x.overlap), ...scored.filter((x) => !x.overlap).sort((a, b) => b.sim - a.sim).slice(0, 5)];
    const out: DecisionTimelineEntry[] = [];
    for (const { d, sim } of pick) {
      const supersedes = (await this.store.linksFrom([d.id], ["SUPERSEDES"])).filter((l) => !l.rejected && l.props?.["state"] === "applied").map((l) => l.to);
      out.push({
        at: d.decidedAt, type: "recorded", id: d.id, kind: "decision", title: `Decision recorded by ${d.author ?? d.deciders[0] ?? "someone"}`,
        text: `${d.statement}${d.rationale ? `\nRationale: ${d.rationale}` : ""}`, authority: d.authority, authors: d.deciders,
        decisionWording: true, status: d.status, ...(d.supersededBy ? { supersededBy: d.supersededBy } : {}), ...(supersedes.length ? { supersedes } : {}),
        relevance: round(sim),
      });
    }
    return out;
  }

  private async markEvidence(segmentIds: string[], superseded: boolean): Promise<void> {
    for (const s of await this.store.getSegments(segmentIds)) {
      await this.store.patchSegments([s.id], { priors: { popularity: s.priors?.popularity ?? 0, ...(superseded ? { refersToSuperseded: true } : {}) } });
    }
  }

  private async vector(d: Decision): Promise<number[]> {
    const key = `${d.id}:${sha256(d.statement)}`;
    let v = this.vectors.get(key);
    if (!v) {
      [v] = await this.embedder.embed([{ text: `${d.statement}${d.scope.length ? ` (${d.scope.join(", ")})` : ""}` }], "document");
      this.vectors.set(key, v!);
    }
    return v!;
  }
}

function link(projectId: string, type: Link["type"], from: string, to: string, method: Link["method"], confidence: number, createdAt: Instant, evidence?: string): Link {
  return { id: stableId("lnk", projectId, type, from, to), projectId, type, from, to, method, confidence, createdAt, ...(evidence ? { evidence } : {}) };
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}
