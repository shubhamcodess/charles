import type { DecisionModel, Embedder, Reranker } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { Ranker, type RankChannels } from "@kg/ranking";
import { buildEstate, type Estate, type GoldenSet } from "./corpus.js";
import { freshnessViolation, mean, ndcgAt, percentile, reciprocalRank, recallAt } from "./metrics.js";

export interface Models {
  embedder: Embedder;
  reranker: Reranker;
  decisions?: DecisionModel;
}

/** A retrieval system under test: returns artifact ids, best first. */
export interface System {
  name: string;
  run(projectId: string, question: string, anchors?: string[]): Promise<string[]>;
}

export interface SystemScore {
  system: string;
  ndcg10: number;
  recall20: number;
  mrr: number;
  freshnessViolations: number;
  p50ms: number;
  p95ms: number;
  perQuestion: Array<{ id: string; ndcg10: number; recall20: number; rr: number; stale: boolean; top: string[] }>;
}

export interface AskScore {
  okRate: number;
  meanTokens: number;
  p95ms: number;
  /** Share of questions whose pack contains at least one document judged 2. */
  answeredRate: number;
}

export interface EvalReport {
  corpus: string;
  questions: number;
  embedModel: string;
  rerankModel: string;
  systems: SystemScore[];
  ask: AskScore;
  at: string;
}

function dedupe(ids: string[]): string[] {
  return [...new Set(ids)];
}

async function toArtifacts(store: KnowledgeStore, segIds: string[]): Promise<string[]> {
  const segs = new Map((await store.getSegments(segIds)).map((s) => [s.id, s.artifactId]));
  return dedupe(segIds.map((id) => segs.get(id)).filter((x): x is string => !!x));
}

/** The systems compared on every run: the full ranker, single-channel baselines and ablations. */
export function standardSystems(store: KnowledgeStore, m: Models): System[] {
  const ranker = (channels?: RankChannels) => new Ranker({ store, ...m, ...(channels ? { channels } : {}) });
  const viaRanker = (name: string, r: Ranker): System => ({
    name,
    async run(projectId, question, anchors) {
      const res = await r.search(projectId, question, { limit: 50, ...(anchors?.length ? { anchors } : {}) });
      return dedupe(res.items.map((i) => i.artifactId));
    },
  });
  return [
    viaRanker("full", ranker()),
    {
      name: "bm25-only",
      async run(projectId, question) {
        return toArtifacts(store, (await store.textSearch(projectId, question, 100)).map((h) => h.id));
      },
    },
    {
      name: "vector-only",
      async run(projectId, question) {
        const [v] = await m.embedder.embed([{ text: question }], "query");
        return toArtifacts(store, (await store.vectorSearch(projectId, m.embedder.model, m.embedder.dimensions, v!, 100)).map((h) => h.id));
      },
    },
    viaRanker("no-graph", ranker({ graph: false })),
    viaRanker("no-rerank", ranker({ rerank: false })),
  ];
}

export async function evaluate(store: KnowledgeStore, models: Models, estate: Estate, golden: GoldenSet, opts: { systems?: System[]; projectId?: string; budgetTokens?: number; docToArt?: Map<string, string> } = {}): Promise<EvalReport> {
  const projectId = opts.projectId ?? "eval";
  // With docToArt the store already holds the estate (an imported snapshot); otherwise build it.
  const docToArt = opts.docToArt ?? (await buildEstate(store, models.embedder, estate, projectId));
  const artToDoc = new Map([...docToArt].map(([d, a]) => [a, d]));
  const systems = opts.systems ?? standardSystems(store, models);
  const scores: SystemScore[] = [];
  for (const sys of systems) {
    const per: SystemScore["perQuestion"] = [];
    const ms: number[] = [];
    for (const q of golden.questions) {
      const t = performance.now();
      const ranked = (await sys.run(projectId, q.question, q.anchors)).map((a) => artToDoc.get(a) ?? a);
      ms.push(performance.now() - t);
      per.push({ id: q.id, ndcg10: ndcgAt(ranked, q.relevant, 10), recall20: recallAt(ranked, q.relevant, 20), rr: reciprocalRank(ranked, q.relevant), stale: freshnessViolation(ranked, q.relevant, q.stale), top: ranked.slice(0, 5) });
    }
    scores.push({
      system: sys.name,
      ndcg10: mean(per.map((p) => p.ndcg10)),
      recall20: mean(per.map((p) => p.recall20)),
      mrr: mean(per.map((p) => p.rr)),
      freshnessViolations: per.filter((p) => p.stale).length,
      p50ms: percentile(ms, 50),
      p95ms: percentile(ms, 95),
      perQuestion: per,
    });
  }

  const ranker = new Ranker({ store, ...models });
  const askMs: number[] = [];
  const tokens: number[] = [];
  let ok = 0;
  let answered = 0;
  for (const q of golden.questions) {
    const t = performance.now();
    const pack = await ranker.ask(projectId, { question: q.question, budgetTokens: opts.budgetTokens ?? 3000, ...(q.anchors ? { anchors: q.anchors } : {}) });
    askMs.push(performance.now() - t);
    tokens.push(pack.usedTokens);
    if (pack.status === "ok") ok++;
    if (pack.items.some((i) => (q.relevant[artToDoc.get(i.artifactId) ?? ""] ?? 0) >= 2)) answered++;
  }
  const n = golden.questions.length;
  return {
    corpus: golden.corpus,
    questions: n,
    embedModel: `${models.embedder.model}@${models.embedder.dimensions}`,
    rerankModel: models.reranker.model,
    systems: scores,
    ask: { okRate: ok / n, meanTokens: mean(tokens), p95ms: percentile(askMs, 95), answeredRate: answered / n },
    at: new Date().toISOString(),
  };
}

export function formatReport(r: EvalReport): string {
  const pad = (s: string, n: number) => s.padEnd(n);
  const f = (x: number) => x.toFixed(3);
  const lines = [
    `corpus ${r.corpus} · ${r.questions} questions · embed ${r.embedModel} · rerank ${r.rerankModel}`,
    "",
    `${pad("system", 12)} ${pad("nDCG@10", 8)} ${pad("R@20", 6)} ${pad("MRR", 6)} ${pad("stale", 6)} ${pad("p50 ms", 7)} p95 ms`,
    ...r.systems.map((s) => `${pad(s.system, 12)} ${pad(f(s.ndcg10), 8)} ${pad(f(s.recall20), 6)} ${pad(f(s.mrr), 6)} ${pad(String(s.freshnessViolations), 6)} ${pad(s.p50ms.toFixed(1), 7)} ${s.p95ms.toFixed(1)}`),
    "",
    `ask_context: ok ${(r.ask.okRate * 100).toFixed(0)}% · answer in pack ${(r.ask.answeredRate * 100).toFixed(0)}% · mean tokens ${r.ask.meanTokens.toFixed(0)} · p95 ${r.ask.p95ms.toFixed(1)} ms`,
  ];
  return lines.join("\n");
}
