// Verification and ranking for the demo: planted stale pages checked against a small code estate,
// and a query log with helpful and unhelpful marks for the ranking page to learn from.
import { seedDrift, type EstateDocument, type GoldenSet } from "@kg/eval";
import type { HeuristicDecisionModel } from "@kg/inference";
import { Verifier } from "@kg/ledger";
import { StaticCodeGraph, syncCodeRefs, type CodeSymbol } from "@kg/linking";
import type { LearnReport, Ranker, RankWeights } from "@kg/ranking";
import type { KnowledgeStore } from "@kg/store";

/**
 * Eight services from the evaluation's drift set, one per kind of drift (renamed member, removed class,
 * topic, config key, route, callee and two behaviour changes). Each has a page that matches the code and a
 * newer one that describes it as it was. The services don't share names with the shop estate's classes.
 */
export function demoDrift() {
  const seed = seedDrift(16);
  const services = new Set([...new Set(seed.planted.map((p) => p.service.toLowerCase()))].slice(8));
  const documents: EstateDocument[] = seed.estate.documents.filter((d) => services.has(d.id.slice(d.id.indexOf("-") + 1)));
  return { seed, documents };
}

/** The code scans (an old one, then the current one) and a verifier that checks against the current one. */
export async function seedVerification(
  store: KnowledgeStore,
  projectId: string,
  shopSymbols: CodeSymbol[],
  drift: ReturnType<typeof demoDrift>,
  docToArtifact: Map<string, string>,
  decisions: HeuristicDecisionModel,
): Promise<Verifier> {
  const { seed, documents } = drift;
  // Commits that look like the real thing, so "checked at" reads as it would on a paired project.
  const at = (commit: string) => (s: CodeSymbol) => ({ ...s, commit });
  await syncCodeRefs(store, projectId, new StaticCodeGraph([...shopSymbols, ...seed.oldSymbols].map(at("b81e07d"))));
  const graph = new StaticCodeGraph([...shopSymbols, ...seed.newSymbols].map(at("4f2a9c1")), seed.sources, seed.facts);
  await syncCodeRefs(store, projectId, graph);
  const verifier = new Verifier({ store, codeGraphFor: async () => graph, decisions });
  const segs: string[] = [];
  for (const d of documents) {
    const art = docToArtifact.get(d.id);
    if (art) segs.push(...(await store.listSegmentsByArtifact(art)).map((s) => s.id));
  }
  // Two of the stale pages are left unchecked, so "Check again" has something to find.
  const unchecked = new Set(documents.filter((d) => d.id.startsWith("stale-")).slice(-2).map((d) => docToArtifact.get(d.id)));
  const first = [];
  for (const id of segs) {
    const [s] = await store.getSegments([id]);
    if (s && !unchecked.has(s.artifactId)) first.push(id);
  }
  await verifier.verifySegments(projectId, first);
  return verifier;
}

/** Learned weights kept in memory for the demo (the real server keeps a file per project). */
export class MemoryWeights {
  private readonly applied = new Map<string, { weights: RankWeights; appliedAt: string; pairs: number; queries: number; heldOut: LearnReport["heldOut"] }>();
  get(projectId: string) {
    return this.applied.get(projectId);
  }
  weights(projectId: string) {
    return this.applied.get(projectId)?.weights;
  }
  async apply(projectId: string, r: LearnReport) {
    const a = { weights: r.proposed, appliedAt: new Date().toISOString(), pairs: r.pairs, queries: r.queries, heldOut: r.heldOut };
    this.applied.set(projectId, a);
    return a;
  }
  async reset(projectId: string) {
    this.applied.delete(projectId);
  }
}

/**
 * The evaluation's questions asked through the real ranker, each marked the way a reader would: the
 * pages that answer it helpful, the out-of-date ones unhelpful. Asked twice in other words, so there is
 * enough feedback for a proposal.
 */
export async function seedQueryLog(store: KnowledgeStore, ranker: Ranker, projectId: string, golden: GoldenSet, docToArtifact: Map<string, string>) {
  const segsOf = async (docs: string[]) => {
    const out = new Set<string>();
    for (const d of docs) {
      const art = docToArtifact.get(d);
      if (art) for (const s of await store.listSegmentsByArtifact(art, true)) out.add(s.id);
    }
    return out;
  };
  const phrasings = (q: string) => [q, `Quick question: ${q.charAt(0).toLowerCase()}${q.slice(1)}`, `${q.replace(/\?$/, "")}, according to the docs?`];
  for (const g of golden.questions) {
    const good = await segsOf(Object.keys(g.relevant));
    const bad = await segsOf(g.stale ?? []);
    for (const q of phrasings(g.question)) {
      const pack = await ranker.ask(projectId, { question: q, budgetTokens: 2000 });
      const ids = pack.items.map((i) => i.segmentId);
      const helpful = ids.filter((id) => good.has(id));
      // Readers also mark the top result unhelpful when it doesn't answer the question.
      const unhelpful = ids.filter((id) => bad.has(id) || (!good.has(id) && id === ids[0]));
      if (helpful.length || unhelpful.length) await store.updateQueryFeedback(pack.queryId, helpful, unhelpful);
    }
  }
}
