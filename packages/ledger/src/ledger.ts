import { FOREVER, NotFoundError, now, sha256, stableId, type Decision, type DecisionOrigin, type DecisionStatus, type Instant, type Link, type Segment, type Viewer } from "@kg/core";
import { VisibilityCheck } from "./access.js";
import type { DecisionModel, Embedder, Extractor } from "@kg/inference";
import { cosine, type KnowledgeStore } from "@kg/store";
import { loadLexicon, type LexiconEntry } from "@kg/linking";
import { extractDecision, findCandidates, resolveScope } from "./extract.js";

export interface LedgerModels {
  embedder: Embedder;
  decisions: DecisionModel;
  extractor: Extractor;
}

export interface LedgerOptions {
  /** Source-pack hints that mark a segment as a decision candidate without the model. */
  hints?: RegExp[];
  /** Pattern for revert commits and PRs; group 1 is the reverted title. */
  revertPattern?: RegExp;
  /** A supersession is applied without asking at or above this confidence (and equal or higher authority). */
  autoApply?: number;
  /** Extracted decisions below this confidence are proposed and asked about in the channel. */
  askBelow?: number;
  /** Two decisions this similar (cosine of statements) with overlapping scope are compared. */
  similarity?: number;
  clock?: () => Instant;
}

export interface RecordInput {
  statement: string;
  author: string;
  origin?: Exclude<DecisionOrigin, "extracted">;
  rationale?: string;
  scope?: string[];
  /** Segment ids the decision rests on. */
  evidence?: string[];
  decidedAt?: Instant;
  status?: Extract<DecisionStatus, "accepted" | "proposed">;
  alternatives?: string[];
  deciders?: string[];
}

export interface LandResult {
  decision: Decision;
  /** Older decisions this one superseded automatically. */
  superseded: string[];
  /** Supersessions waiting for a person (questions in the channel). */
  pending: string[];
}

export interface ScanResult {
  candidates: number;
  decisions: Decision[];
  superseded: number;
  pending: number;
  reverted: string[];
}

export interface DecisionView {
  decision: Decision;
  current: boolean;
  score: number;
  /** Oldest first: what it replaced and what replaced it. */
  chain: Array<Pick<Decision, "id" | "statement" | "status" | "decidedAt">>;
}

export interface FindInput {
  query?: string;
  scope?: string[];
  status?: DecisionStatus[];
  asOf?: Instant;
  /** Include superseded, reverted and rejected decisions. */
  history?: boolean;
  limit?: number;
  /** Central mode: leave out decisions found only in content the viewer may not read. */
  viewer?: Viewer;
}

const REPLACE_CUES = /\b(instead of|no longer|replac\w*|supersed\w*|switch(ed|ing)? (\S+ ){0,3}(from|to)|mov(e|ed|ing) (\S+ ){0,3}(from|away|to)|migrat\w*|deprecat\w*|stop(ped)? using|from now on)\b/i;
const DEFAULT_REVERT = /^Revert "(.+)"/;
/** Between a design page (0.75) and an ADR (0.9). */
const CODE_CHANGE_AUTHORITY = 0.8;

/** The decision ledger: candidates, extraction, scope, supersession, reverts and lookups. */
export class Ledger {
  private readonly vectors = new Map<string, number[]>();
  private readonly o: Required<Omit<LedgerOptions, "clock">> & { clock?: () => Instant };

  constructor(private readonly store: KnowledgeStore, private readonly models: LedgerModels, opts: LedgerOptions = {}) {
    this.o = { hints: [], revertPattern: DEFAULT_REVERT, autoApply: 0.75, askBelow: 0.7, similarity: 0.55, ...opts };
  }

  private now(): Instant {
    return this.o.clock?.() ?? now();
  }

  /** Find decisions in new or changed segments, add them, supersede what they replace, apply reverts. */
  async scanSegments(projectId: string, segmentIds: string[]): Promise<ScanResult> {
    const segments = (await this.store.getSegments(segmentIds)).filter((s) => s.projectId === projectId);
    const result: ScanResult = { candidates: 0, decisions: [], superseded: 0, pending: 0, reverted: await this.applyReverts(projectId, segments) };
    // A revert is handled above; its message quotes the reverted change and is not a new decision.
    const reverts = new Set<string>();
    for (const id of new Set(segments.filter((s) => s.kind === "commit" || s.kind === "pull-request").map((s) => s.artifactId))) {
      const a = await this.store.getArtifact(id);
      if (a && this.o.revertPattern.test(a.title)) reverts.add(id);
    }
    const candidates = await findCandidates(segments.filter((s) => !reverts.has(s.artifactId)), this.models.decisions, this.o.hints);
    result.candidates = candidates.length;
    if (!candidates.length) return result;
    const lexicon = await loadLexicon(this.store, projectId);
    for (const c of candidates) {
      const x = await extractDecision(this.models.extractor, c.segment.text);
      if (!x) continue;
      const artifact = await this.store.getArtifact(c.segment.artifactId);
      const { scope, targets, unresolved } = resolveScope(x.scope, c.segment.text, lexicon);
      // Confidence: how sure the candidate pass was, lowered when scope names did not resolve.
      const confidence = round(c.probability * (unresolved.length && !targets.length ? 0.8 : 1));
      const status: DecisionStatus = x.status === "rejected" ? "rejected" : x.status === "proposed" || confidence < this.o.askBelow ? "proposed" : "accepted";
      const decidedAt = x.decidedAt ?? artifact?.updatedAt ?? artifact?.createdAt ?? c.segment.validFrom;
      const at = this.now();
      const d: Decision = {
        id: stableId("dec", projectId, c.segment.id),
        projectId, statement: x.statement, scope, status, decidedAt,
        deciders: x.deciders.length ? x.deciders : (artifact?.authors ?? []).slice(0, 3),
        authority: c.segment.authority, confidence, origin: "extracted", evidence: [c.segment.id],
        validFrom: decidedAt, validTo: FOREVER, recordedAt: at, recordEnd: FOREVER,
        ...(x.rationale ? { rationale: x.rationale } : {}),
        ...(x.alternatives.length ? { alternatives: x.alternatives } : {}),
      };
      const existing = await this.store.getDecision(d.id);
      if (existing && existing.statement === d.statement) continue; // re-scan of the same text
      const landed = await this.land(d, targets);
      result.decisions.push(landed.decision);
      result.superseded += landed.superseded.length;
      result.pending += landed.pending.length;
    }
    return result;
  }

  /** A decision from a person or an agent (after the user confirmed it). Enters the ledger as accepted. */
  async record(projectId: string, input: RecordInput): Promise<LandResult> {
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
    return this.land(d, targets);
  }

  /** Write a decision with its links, then compare it with accepted decisions on the same scope. */
  async land(d: Decision, targets: LexiconEntry[] = []): Promise<LandResult> {
    await this.store.upsertDecision(d);
    const links: Link[] = [];
    const at = this.now();
    for (const seg of d.evidence) links.push(link(d.projectId, "EVIDENCED_BY", d.id, seg, d.origin === "extracted" ? "model" : "manual", 1, at));
    for (const t of targets) links.push(link(d.projectId, "AFFECTS", d.id, t.targetId, "lexicon", t.weight, at, t.term));
    if (links.length) await this.store.upsertLinks(links);
    const out: LandResult = { decision: d, superseded: [], pending: [] };
    if (d.status !== "accepted") return out;

    const others = (await this.store.listDecisions(d.projectId, { status: ["accepted"] })).filter((o) => o.id !== d.id);
    const mine = new Set(d.scope.map((s) => s.toLowerCase()));
    const v = await this.vector(d);
    for (const o of others) {
      const overlap = o.scope.some((s) => mine.has(s.toLowerCase()));
      const sim = cosine(v, await this.vector(o));
      if (!(overlap ? sim >= this.o.similarity : sim >= Math.max(0.8, this.o.similarity))) continue;
      const [newer, older] = d.decidedAt >= o.decidedAt ? [d, o] : [o, d];
      const check = await this.models.decisions.verify(older.statement, newer.statement);
      const replaces = check.verdict === "contradicted" || REPLACE_CUES.test(newer.statement);
      if (!replaces) continue;
      const certainty = check.verdict === "contradicted" ? (check.probabilities.contradicted ?? 0.5) : 0.6;
      const confident = Math.min(newer.confidence, certainty + (REPLACE_CUES.test(newer.statement) ? 0.2 : 0)) >= this.o.autoApply;
      if ((await this.changeAuthority(newer)) >= older.authority && confident) {
        await this.supersede(newer.id, older.id, check.verdict === "contradicted" ? "model" : "cue");
        out.superseded.push(older.id);
        if (older.id === d.id) break; // this decision is itself out of date
      } else {
        await this.store.upsertLinks([{ ...link(d.projectId, "SUPERSEDES", newer.id, older.id, "model", round(certainty), at, `${check.verdict}`), props: { state: "pending" } }]);
        out.pending.push(older.id);
      }
    }
    if (out.superseded.includes(d.id)) out.decision = (await this.store.getDecision(d.id)) ?? d;
    return out;
  }

  /** Mark `olderId` superseded by `newerId`: its validity ends when the newer one was decided. */
  async supersede(newerId: string, olderId: string, method: "model" | "cue" | "human"): Promise<void> {
    const [newer, older] = await Promise.all([this.store.getDecision(newerId), this.store.getDecision(olderId)]);
    if (!newer || !older) throw new NotFoundError("decision", newer ? olderId : newerId);
    await this.store.upsertDecision({ ...older, status: "superseded", supersededBy: newer.id, validTo: newer.decidedAt < older.validTo ? newer.decidedAt : older.validTo });
    await this.store.upsertLinks([{ ...link(newer.projectId, "SUPERSEDES", newer.id, older.id, method === "human" ? "manual" : "model", 1, this.now(), method), props: { state: "applied" } }]);
    await this.markEvidence(older.evidence, true);
    await this.rechain(newer.id);
  }

  /**
   * Keep a supersession chain linear in decision time. Decisions can arrive out of order (an old
   * page synced after a newer commit), which would leave the newest decision superseding all of them
   * directly. Each decision is instead superseded by the next one in time, so its validity ends when
   * the next one was decided, and a revert brings back only the decision just before (D-053).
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
        await this.store.upsertLinks([{ ...link(older.projectId, "SUPERSEDES", newer.id, older.id, "model", 1, at, "chain order"), props: { state: "applied" } }]);
      }
    }
  }

  /** Reject a pending supersession: both decisions stay as they are. */
  async rejectSupersession(newerId: string, olderId: string): Promise<void> {
    const l = (await this.store.linksFrom([newerId], ["SUPERSEDES"])).find((x) => x.to === olderId);
    if (l) await this.store.upsertLinks([{ ...l, rejected: true, props: { ...(l.props ?? {}), state: "rejected" } }]);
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
      await this.store.upsertDecision({ ...d, status: "rejected", validTo: this.now() });
      return { decision: { ...d, status: "rejected" }, superseded: [], pending: [] };
    }
    const confirmed: Decision = { ...d, status: "accepted", confidence: 1, deciders: [...new Set([...d.deciders, author])] };
    return this.land(confirmed);
  }

  /** Decisions for a query or scope, current ones first, each with its supersession chain. */
  async find(projectId: string, input: FindInput = {}): Promise<DecisionView[]> {
    const status = input.status ?? (input.history || input.asOf ? undefined : ["accepted"]);
    const all = await this.store.listDecisions(projectId, { ...(status ? { status } : {}), ...(input.scope?.length ? { scope: input.scope } : {}), ...(input.asOf ? { asOf: input.asOf } : {}) });
    const pool = input.history || input.status ? all : input.asOf ? all.filter((d) => d.status !== "proposed" && d.status !== "rejected") : all.filter((d) => d.status === "accepted");
    const q = input.query?.trim() ? (await this.models.embedder.embed([{ text: input.query }], "query"))[0] : undefined;
    const views: DecisionView[] = [];
    const vis = new VisibilityCheck(this.store, input.viewer);
    for (const raw of pool) {
      const d = await vis.decision(raw);
      if (!d) continue;
      const current = input.asOf ? d.status !== "rejected" && d.status !== "proposed" : d.status === "accepted" && d.validTo === FOREVER;
      const sim = q ? cosine(q, await this.vector(d, "query-side")) : 0;
      const score = (q ? sim : 0.5) + (current ? 0.15 : 0) + d.confidence * 0.05;
      views.push({ decision: d, current, score: round(score), chain: [] });
    }
    views.sort((a, b) => b.score - a.score || b.decision.decidedAt.localeCompare(a.decision.decidedAt));
    const top = views.slice(0, input.limit ?? 10);
    for (const v of top) {
      const chain = await this.chain(v.decision.id);
      v.chain = [];
      for (const c of chain) {
        const full = c.id === v.decision.id ? v.decision : await this.store.getDecision(c.id);
        if (full && (await vis.decision(full))) v.chain.push(c);
      }
    }
    return top;
  }

  /**
   * Authority when replacing an older decision. A commit, or a merged pull request, that says it
   * replaces a decision changed the code, and code outranks documents in the trust order, so it may
   * replace a design page. Reviews, meetings and chat still need a person to confirm (D-052).
   */
  private async changeAuthority(d: Decision): Promise<number> {
    const [seg] = await this.store.getSegments(d.evidence.slice(0, 1));
    if (!seg) return d.authority;
    if (seg.kind === "commit") return Math.max(d.authority, CODE_CHANGE_AUTHORITY);
    if (seg.kind === "pull-request") {
      const a = await this.store.getArtifact(seg.artifactId);
      if (a?.metadata?.["state"] === "merged") return Math.max(d.authority, CODE_CHANGE_AUTHORITY);
    }
    return d.authority;
  }

  /** The supersession chain through a decision, oldest first. */
  async chain(decisionId: string): Promise<DecisionView["chain"]> {
    const seen = new Map<string, Decision>();
    const queue = [decisionId];
    while (queue.length && seen.size < 50) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      const d = await this.store.getDecision(id);
      if (!d) continue;
      seen.set(id, d);
      const ls = [...(await this.store.linksFrom([id], ["SUPERSEDES"])), ...(await this.store.linksTo([id], ["SUPERSEDES"]))];
      for (const l of ls) if (!l.rejected && l.props?.["state"] === "applied") queue.push(l.from === id ? l.to : l.from);
    }
    return [...seen.values()].sort((a, b) => a.decidedAt.localeCompare(b.decidedAt)).map((d) => ({ id: d.id, statement: d.statement, status: d.status, decidedAt: d.decidedAt }));
  }

  /** Pending supersessions, for the channel's questions. */
  async pendingSupersessions(projectId: string): Promise<Array<{ newer: Decision; older: Decision; link: Link }>> {
    const accepted = await this.store.listDecisions(projectId, { status: ["accepted"] });
    const links = (await this.store.linksFrom(accepted.map((d) => d.id), ["SUPERSEDES"])).filter((l) => !l.rejected && l.props?.["state"] === "pending");
    const byId = new Map(accepted.map((d) => [d.id, d]));
    return links.map((l) => ({ newer: byId.get(l.from)!, older: byId.get(l.to)!, link: l })).filter((x) => x.newer && x.older);
  }

  /** Revert commits and PRs ("Revert "<title>"") undo the decisions evidenced by what they revert. */
  private async applyReverts(projectId: string, segments: Segment[]): Promise<string[]> {
    const reverted: string[] = [];
    const arts = new Set(segments.filter((s) => s.kind === "commit" || s.kind === "pull-request").map((s) => s.artifactId));
    for (const id of arts) {
      const a = await this.store.getArtifact(id);
      const m = a && this.o.revertPattern.exec(a.title);
      if (!a || !m?.[1]) continue;
      const title = m[1].trim().toLowerCase();
      const targets = (await this.store.listArtifacts(projectId, { kinds: [a.kind] })).filter((x) => x.id !== a.id && x.title.trim().toLowerCase() === title);
      for (const t of targets) {
        const segIds = (await this.store.listSegmentsByArtifact(t.id, true)).map((s) => s.id);
        const decs = (await this.store.linksTo(segIds, ["EVIDENCED_BY"])).map((l) => l.from);
        for (const did of new Set(decs)) {
          const d = await this.store.getDecision(did);
          if (d && d.status === "accepted") {
            await this.revert(did, segments.find((s) => s.artifactId === a.id)?.id);
            reverted.push(did);
          }
        }
      }
    }
    return reverted;
  }

  private async markEvidence(segmentIds: string[], superseded: boolean): Promise<void> {
    for (const s of await this.store.getSegments(segmentIds)) {
      await this.store.patchSegments([s.id], { priors: { popularity: s.priors?.popularity ?? 0, ...(superseded ? { refersToSuperseded: true } : {}) } });
    }
  }

  private async vector(d: Decision, _side?: string): Promise<number[]> {
    const key = `${d.id}:${sha256(d.statement)}`;
    let v = this.vectors.get(key);
    if (!v) {
      [v] = await this.models.embedder.embed([{ text: `${d.statement}${d.scope.length ? ` (${d.scope.join(", ")})` : ""}` }], "document");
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
