/**
 * Run the evaluation harness: `pnpm eval [corpusDir] [--out report.json] [--store neo4j]`.
 * Prints the retrieval report for the corpus, the decision-chain report (Phase 2), and the planted
 * stale-fact report with the snapshot round trip (Phase 3), and the media questions (Phase 4).
 * Uses KG_INFERENCE_MODE (fake or real) for models; the store is in memory unless --store neo4j.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSettings } from "@kg/config";
import { createModelSuite } from "@kg/inference";
import { MemoryStore, Neo4jStore, type KnowledgeStore } from "@kg/store";
import { loadCorpus } from "./corpus.js";
import { evaluate, formatReport } from "./harness.js";
import { evaluateDecisionChains, formatDecisionReport } from "./decisions.js";
import { evaluateDrift, formatDriftReport, snapshotRoundTrip } from "./drift.js";
import { evaluateMedia, formatMediaReport } from "./media.js";

const here = dirname(fileURLToPath(import.meta.url));

async function main(argv: string[]): Promise<void> {
  const args = [...argv];
  const flag = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const out = flag("--out");
  const storeKind = flag("--store") ?? "memory";
  const dir = resolve(args[0] ?? resolve(here, "../corpora/synthetic"));
  const settings = loadSettings();
  const models = createModelSuite(settings);
  let store: KnowledgeStore;
  if (storeKind === "neo4j") store = new Neo4jStore(settings.neo4j);
  else store = new MemoryStore();
  const { estate, golden } = await loadCorpus(dir);
  try {
    const report = await evaluate(store, models, estate, golden, { projectId: storeKind === "neo4j" ? `eval-${Date.now()}` : "eval" });
    process.stdout.write(`${formatReport(report)}\n`);
    const decisions = await evaluateDecisionChains(storeKind === "neo4j" ? store : new MemoryStore(), models, storeKind === "neo4j" ? { projectId: `eval-decisions-${Date.now()}` } : {});
    process.stdout.write(`\n${formatDecisionReport(decisions)}\n`);
    const drift = (await evaluateDrift(new MemoryStore(), models)).report;
    process.stdout.write(`\n${formatDriftReport(drift)}\n`);
    const snapshot = await snapshotRoundTrip(models, estate, golden);
    process.stdout.write(`snapshot round trip: nDCG@10 ${snapshot.before.ndcg10.toFixed(3)} -> ${snapshot.after.ndcg10.toFixed(3)}${snapshot.same ? " (same)" : " (DIFFERENT)"}\n`);
    const media = await evaluateMedia(new MemoryStore(), models, { dataDir: settings.dataDir });
    process.stdout.write(`\n${formatMediaReport(media)}\n`);
    if (out) {
      await mkdir(dirname(resolve(out)), { recursive: true });
      await writeFile(resolve(out), JSON.stringify({ ...report, decisions, drift, snapshot, media }, null, 2));
    }
  } finally {
    await store.close();
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
