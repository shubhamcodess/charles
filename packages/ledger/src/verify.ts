import { now, parentSymbolKey, stableId, type Claim, type CodeRef, type Instant, type Segment, type Verdict, type Verification, type VerificationState } from "@kg/core";
import type { DecisionModel } from "@kg/inference";
import type { CodeGraph, CodeRelation } from "@kg/linking";
import type { KnowledgeStore } from "@kg/store";
import { CodeIndex, extractClaims, normalizeName } from "./claims.js";

export interface VerifierDeps {
  store: KnowledgeStore;
  /** The project's code graph, when it is paired with one. Without it only existence is checked. */
  codeGraphFor?: (projectId: string) => Promise<CodeGraph | undefined>;
  /** Three-way check for behaviour claims against source text. */
  decisions?: DecisionModel;
  clock?: () => Instant;
  /** A model "contradicted" counts only at this probability or above; below it the claim is insufficient. */
  contradictAt?: number;
}

export interface ClaimResult {
  claim: Claim;
  verdict: Verdict;
  method: Verification["method"];
  evidence?: string;
  commit?: string;
  cached: boolean;
}

export interface SegmentResult {
  segmentId: string;
  state: VerificationState;
  commit?: string;
  claims: ClaimResult[];
}

const RELATIONS: Record<string, CodeRelation> = {
  calls: "calls",
  "publishes-to": "publishes-to",
  "consumes-from": "consumes-from",
  "reads-config": "reads-config",
  "exposes-route": "exposes-route",
};

/** A route mapped without a verb is stored as "ANY /path" by the code graph (D-084); it serves every verb. */
function anyVerbMatches(route: string, want: string): boolean {
  if (!route.startsWith("ANY ")) return false;
  const i = want.indexOf(" ");
  return i > 0 && route.slice(4) === want.slice(i + 1);
}

/** Verdicts from people and agents outrank the code-graph and model checks at the same commit. */
const RANK: Record<Verification["method"], number> = { human: 3, agent: 2, "code-graph": 1, model: 1 };

/**
 * Checks claims against code and keeps the answer per claim and commit, so a claim is checked again
 * only after the code moved. A segment is `drifted` when any claim is contradicted, `verified` when
 * at least one claim is supported and none contradicted, `unverifiable` when nothing could be checked.
 */
export class Verifier {
  constructor(private readonly deps: VerifierDeps) {}

  private at(): Instant {
    return this.deps.clock?.() ?? now();
  }

  /** Verify segments: extract claims if missing, check each, update the segments. */
  async verifySegments(projectId: string, segmentIds: string[], options: { deadline?: number; force?: boolean } = {}): Promise<SegmentResult[]> {
    if (!segmentIds.length) return [];
    const ctx = await this.context(projectId);
    // Never touch another project's segments, whatever ids the caller passed.
    const segs = (await this.deps.store.getSegments(segmentIds)).filter((s) => s.projectId === projectId);
    let claims = await this.deps.store.listClaims(projectId, segmentIds);
    const have = new Set(claims.map((c) => c.segmentId));
    const fresh = segs.filter((s) => !have.has(s.id)).flatMap((s) => extractClaims(s, ctx.index));
    if (fresh.length) {
      await this.deps.store.upsertClaims(fresh);
      claims = [...claims, ...fresh];
    }
    const out: SegmentResult[] = [];
    for (const s of segs) {
      if (options.deadline && Date.now() > options.deadline) break;
      const results: ClaimResult[] = [];
      for (const c of claims.filter((x) => x.segmentId === s.id)) results.push(await this.checkClaim(ctx, c, options.force));
      const human = await this.deps.store.latestVerification(s.id);
      const r = aggregate(s, results, human);
      if (r.state !== s.verification || (r.commit && r.commit !== s.verifiedAt)) {
        await this.deps.store.patchSegments([s.id], { verification: r.state, ...(r.commit ? { verifiedAt: r.commit } : {}) });
      }
      out.push(r);
    }
    return out;
  }

  /** Check one claim, using the cached verdict for this claim at the current commit when there is one. */
  async verifyClaim(projectId: string, claim: Claim, force = false): Promise<ClaimResult> {
    return this.checkClaim(await this.context(projectId), claim, force);
  }

  /**
   * Record a verdict from an agent or a person on a claim or a segment. A segment verdict sets its
   * state directly (supported → verified, contradicted → drifted) until the code moves again.
   */
  async recordVerdict(projectId: string, targetId: string, verdict: Verdict, method: "agent" | "human", evidence?: string): Promise<Verification> {
    const ctx = await this.context(projectId);
    let commit: string | undefined;
    const isClaim = targetId.startsWith("clm_");
    if (!isClaim) {
      const [s] = await this.deps.store.getSegments([targetId]);
      if (!s || s.projectId !== projectId) throw new Error(`segment not found: ${targetId}`);
      const claims = await this.deps.store.listClaims(projectId, [targetId]);
      commit = claims.length ? ctx.commitOf(claims[0]!.subject) : undefined;
    } else {
      const claim = (await this.deps.store.listClaims(projectId)).find((c) => c.id === targetId);
      if (!claim) throw new Error(`claim not found: ${targetId}`);
      commit = ctx.commitOf(claim.subject);
    }
    const at = this.at();
    const v: Verification = { id: stableId("ver", targetId, commit ?? "", method, at), projectId, targetId, verdict, ...(commit ? { commit } : {}), at, method, ...(evidence ? { evidence } : {}) };
    await this.deps.store.putVerification(v);
    if (!isClaim) {
      const state: VerificationState = verdict === "supported" ? "verified" : verdict === "contradicted" ? "drifted" : "unverifiable";
      await this.deps.store.patchSegments([targetId], { verification: state, ...(commit ? { verifiedAt: commit } : {}) });
    } else {
      const claim = (await this.deps.store.listClaims(projectId)).find((c) => c.id === targetId)!;
      await this.verifySegments(projectId, [claim.segmentId]);
    }
    return v;
  }

  private async context(projectId: string) {
    const store = this.deps.store;
    const refs = await store.listCodeRefs(projectId);
    const index = new CodeIndex(refs);
    const byKey = new Map(refs.map((r) => [r.symbolKey, r]));
    const graph = await this.deps.codeGraphFor?.(projectId);
    const repoCommits = new Map<string, string>();
    if (graph) for (const r of await graph.repositories()) if (r.commit) repoCommits.set(r.repo, r.commit);
    const kinds = new Set(graph?.relationKinds ? await graph.relationKinds() : []);
    const commitOf = (symbolKey: string): string | undefined => {
      const repo = symbolKey.split("::")[0]!;
      return repoCommits.get(repo) ?? byKey.get(symbolKey)?.lastSeenCommit ?? refs.find((r) => r.repo === repo && r.lastSeenCommit)?.lastSeenCommit;
    };
    return { projectId, index, byKey, graph, kinds, commitOf };
  }

  private async checkClaim(ctx: Awaited<ReturnType<Verifier["context"]>>, claim: Claim, force = false): Promise<ClaimResult> {
    const commit = ctx.commitOf(claim.subject);
    const prior = await this.deps.store.latestVerification(claim.id);
    if (prior && !force && prior.commit === commit && (prior.method === "human" || prior.method === "agent" || prior.id === cacheId(claim.id, commit))) {
      return { claim, verdict: prior.verdict, method: prior.method, ...(prior.evidence ? { evidence: prior.evidence } : {}), ...(commit ? { commit } : {}), cached: true };
    }
    const { verdict, method, evidence } = await this.check(ctx, claim);
    const v: Verification = { id: cacheId(claim.id, commit), projectId: claim.projectId, targetId: claim.id, verdict, ...(commit ? { commit } : {}), at: this.at(), method, ...(evidence ? { evidence } : {}) };
    await this.deps.store.putVerification(v);
    return { claim, verdict, method, ...(evidence ? { evidence } : {}), ...(commit ? { commit } : {}), cached: false };
  }

  private async check(ctx: Awaited<ReturnType<Verifier["context"]>>, claim: Claim): Promise<{ verdict: Verdict; method: Verification["method"]; evidence?: string }> {
    const ref: CodeRef | undefined = ctx.byKey.get(claim.subject);
    // A method's ref carries its class as the fqn; name the method itself when it is gone.
    const gone = (r: CodeRef) => `${r.kind === "method" ? memberName(r) : r.fqn} no longer exists`;
    if (claim.predicate === "exists") {
      if (!ref) return { verdict: "insufficient", method: "code-graph", evidence: "not in the code graph" };
      if (!ref.exists) return { verdict: "contradicted", method: "code-graph", evidence: gone(ref) };
      if (claim.object) {
        // "Class.member" where the member was not found: contradicted only if members of the class were scanned.
        if (ctx.index.hasMembers.has(claim.subject)) return { verdict: "contradicted", method: "code-graph", evidence: `${ref.fqn} has no member ${claim.object}` };
        return { verdict: "insufficient", method: "code-graph", evidence: "members of this class were not scanned" };
      }
      return { verdict: "supported", method: "code-graph" };
    }
    if (ref && !ref.exists) return { verdict: "contradicted", method: "code-graph", evidence: gone(ref) };
    const relation = RELATIONS[claim.predicate];
    if (relation) {
      if (!ctx.graph?.related || !ctx.kinds.has(relation) || !claim.object) return { verdict: "insufficient", method: "code-graph", evidence: `no ${relation} data in the code graph` };
      const objects = (await ctx.graph.related([claim.subject], relation)).map((o) => normalizeName(claim.predicate, o));
      if (!objects.length) return { verdict: "insufficient", method: "code-graph", evidence: `no ${relation} relation found for the subject` };
      const want = claim.object;
      const hit =
        relation === "calls" ? objects.some((o) => o === want || parentSymbolKeySafe(o) === want)
        : relation === "exposes-route" ? objects.some((o) => o === want || anyVerbMatches(o, want))
        : objects.includes(want);
      return hit
        ? { verdict: "supported", method: "code-graph", evidence: `${relation} ${want}` }
        : { verdict: "contradicted", method: "code-graph", evidence: `${relation}: ${objects.slice(0, 5).join(", ")}` };
    }
    // behaviour: read the code and run the three-way check.
    const source = await readSourceFor(ctx.graph, claim.subject);
    if (!source || !this.deps.decisions) return { verdict: "insufficient", method: "model", evidence: source ? "no decision model" : "source not available" };
    const r = await this.deps.decisions.verify(claim.text, source);
    const p = r.probabilities[r.verdict] ?? 0;
    if (r.verdict === "contradicted" && p < (this.deps.contradictAt ?? 0.7)) return { verdict: "insufficient", method: "model", evidence: "weak contradiction" };
    return { verdict: r.verdict, method: "model", evidence: `source of ${claim.subject}` };
  }
}

/** "com.shop.OrderService.cancelOrder" for a method ref, read from its symbol key. */
function memberName(r: CodeRef): string {
  const member = r.symbolKey.split("::")[3]?.replace(/\(.*$/, "");
  return member ? `${r.fqn}.${member}` : r.fqn;
}

function parentSymbolKeySafe(key: string): string | undefined {
  try {
    return parentSymbolKey(key);
  } catch {
    return undefined;
  }
}

async function readSourceFor(graph: CodeGraph | undefined, key: string): Promise<string | undefined> {
  if (!graph?.readSource) return undefined;
  return (await graph.readSource(key)) ?? undefined;
}

export function cacheId(claimId: string, commit: string | undefined): string {
  return stableId("ver", claimId, commit ?? "");
}

/** Combine claim verdicts (and a person's or agent's verdict on the whole segment) into a state. */
export function aggregate(s: Pick<Segment, "id">, results: ClaimResult[], segmentVerdict?: Verification): SegmentResult {
  const commit = results.find((r) => r.commit)?.commit;
  if (segmentVerdict && (!segmentVerdict.commit || segmentVerdict.commit === commit) && RANK[segmentVerdict.method] >= 2) {
    const state: VerificationState = segmentVerdict.verdict === "supported" ? "verified" : segmentVerdict.verdict === "contradicted" ? "drifted" : "unverifiable";
    return { segmentId: s.id, state, ...(commit ? { commit } : {}), claims: results };
  }
  if (!results.length) return { segmentId: s.id, state: "unverifiable", claims: results };
  const contradicted = results.some((r) => r.verdict === "contradicted");
  const supported = results.some((r) => r.verdict === "supported" && r.claim.predicate !== "exists");
  const existsOnly = results.every((r) => r.claim.predicate === "exists");
  let state: VerificationState;
  if (contradicted) state = "drifted";
  else if (supported) state = "verified";
  // Every name still exists, but nothing more specific could be checked.
  else if (existsOnly && results.every((r) => r.verdict === "supported")) state = "verified";
  else state = "unverifiable";
  return { segmentId: s.id, state, ...(commit ? { commit } : {}), claims: results };
}
