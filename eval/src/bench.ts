/**
 * Laptop benchmark: `pnpm bench [--segments N] [--store neo4j] [--pdf file.pdf] [--audio file.m4a]`.
 * Measures embedding throughput at the configured and a reduced dimension, reranker latency on 50
 * pairs, decision-model latency, optional Docling and Whisper speed, and vector index build and
 * query time for N synthetic segments. Prints one table; numbers go into NORTHSTAR §6.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSettings } from "@kg/config";
import { createModelSuite, type ModelSuite } from "@kg/inference";
import { MemoryStore, Neo4jStore, type KnowledgeStore } from "@kg/store";
import { buildEstate, type Estate } from "./corpus.js";
import { percentile } from "./metrics.js";
import { Ranker } from "@kg/ranking";

const WORDS = "order payment stock reservation retry decline refund approval session key rotation outbox relay email invoice warehouse customer cart price ticket review deploy rollback cache index query latency service client gateway".split(" ");

function sentence(i: number, n = 60): string {
  let x = i * 2654435761 >>> 0;
  const out: string[] = [];
  for (let k = 0; k < n; k++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out.push(WORDS[x % WORDS.length]!);
  }
  return out.join(" ");
}

async function time<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const r = await fn();
  return [r, performance.now() - t];
}

export interface BenchRow {
  name: string;
  value: string;
}

export async function bench(models: ModelSuite, store: KnowledgeStore, opts: { segments?: number; pdf?: string; audio?: string } = {}): Promise<BenchRow[]> {
  const rows: BenchRow[] = [];
  const texts = Array.from({ length: 256 }, (_, i) => sentence(i));
  const [, embMs] = await time(async () => {
    for (let i = 0; i < texts.length; i += 32) await models.embedder.embed(texts.slice(i, i + 32).map((text) => ({ text })), "document");
  });
  rows.push({ name: `embed ${models.embedder.model}@${models.embedder.dimensions}`, value: `${((texts.length / embMs) * 1000).toFixed(1)} segments/s` });

  const lat: number[] = [];
  for (let r = 0; r < 5; r++) {
    const [, ms] = await time(() => models.reranker.rerank("how are declined payments retried", texts.slice(r * 50, r * 50 + 50)));
    lat.push(ms);
  }
  rows.push({ name: `rerank 50 pairs (${models.reranker.model})`, value: `p50 ${percentile(lat, 50).toFixed(0)} ms, p95 ${percentile(lat, 95).toFixed(0)} ms` });

  const [, decMs] = await time(() => models.decisions.yesNo("Does this passage help answer the question: how are refunds approved", texts.slice(0, 10)));
  rows.push({ name: `decision yes/no on 10 passages (${models.decisions.model})`, value: `${decMs.toFixed(0)} ms` });

  if (opts.pdf) {
    const conv = models.converters.find((c) => c.supports("pdf"));
    if (conv) {
      const [doc, ms] = await time(async () => conv.convert(opts.pdf!, await mkdtemp(join(tmpdir(), "kg-bench-"))));
      const pages = new Set(doc.sections.map((s) => s.page).filter((p) => p !== undefined)).size || 1;
      rows.push({ name: "convert PDF", value: `${pages} pages in ${(ms / 1000).toFixed(1)} s (${((pages / ms) * 60_000).toFixed(1)} pages/min)` });
    }
  }
  if (opts.audio) {
    const [pieces, ms] = await time(() => models.transcriber.transcribe(opts.audio!, {}));
    const secs = pieces.length ? pieces[pieces.length - 1]!.end : 0;
    rows.push({ name: `transcribe (${models.transcriber.model})`, value: `${secs.toFixed(0)} s of audio in ${(ms / 1000).toFixed(1)} s (${secs ? (secs / (ms / 1000)).toFixed(1) : "?"}x real time)` });
  }

  const n = opts.segments ?? 2000;
  const docs = Math.ceil(n / 4);
  const estate: Estate = {
    name: "bench",
    sources: [{ id: "f", kind: "folder", name: "bench" }],
    documents: Array.from({ length: docs }, (_, i) => ({
      id: `d${i}`, source: "f", kind: "document" as const, title: `Doc ${i}`, daysAgo: i % 400,
      sections: Array.from({ length: 4 }, (_, k) => ({ heading: `Part ${k}`, text: sentence(i * 4 + k, 120) })),
    })),
  };
  const projectId = `bench-${Date.now()}`;
  const [, buildMs] = await time(() => buildEstate(store, models.embedder, estate, projectId));
  rows.push({ name: `ingest + embed ${docs * 4} segments`, value: `${(buildMs / 1000).toFixed(1)} s (${(((docs * 4) / buildMs) * 1000).toFixed(0)} segments/s)` });
  const q: number[] = [];
  for (let i = 0; i < 20; i++) {
    const [v] = await models.embedder.embed([{ text: sentence(10_000 + i, 12) }], "query");
    const [, ms] = await time(() => store.vectorSearch(projectId, models.embedder.model, models.embedder.dimensions, v!, 100));
    q.push(ms);
  }
  rows.push({ name: `vector top-100 over ${docs * 4} segments`, value: `p50 ${percentile(q, 50).toFixed(1)} ms, p95 ${percentile(q, 95).toFixed(1)} ms` });
  const samples = new Map<string, number[]>();
  const totals = new Map<string, number>();
  const ranker = new Ranker({ store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions,
    onStage: (stage, ms) => totals.set(stage, (totals.get(stage) ?? 0) + ms),
  });
  await ranker.ask(projectId, { question: sentence(0, 12) });
  for (let index = 0; index < 20; index++) {
    totals.clear();
    const [, elapsed] = await time(() => ranker.ask(projectId, { question: sentence(index % (docs * 4), 12) }));
    totals.set("total", elapsed);
    for (const [stage, ms] of totals) {
      const values = samples.get(stage) ?? [];
      values.push(ms);
      samples.set(stage, values);
    }
  }
  for (const [stage, values] of samples) {
    rows.push({ name: `ask_context ${stage} (n=${values.length})`, value: `p50 ${percentile(values, 50).toFixed(2)} ms, p95 ${percentile(values, 95).toFixed(2)} ms` });
  }
  return rows;
}

async function main(argv: string[]): Promise<void> {
  const flag = (name: string) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const settings = loadSettings();
  const models = createModelSuite(settings);
  const store: KnowledgeStore = flag("--store") === "neo4j" ? new Neo4jStore(settings.neo4j) : new MemoryStore();
  try {
    const rows = await bench(models, store, {
      ...(flag("--segments") ? { segments: Number(flag("--segments")) } : {}),
      ...(flag("--pdf") ? { pdf: flag("--pdf")! } : {}),
      ...(flag("--audio") ? { audio: flag("--audio")! } : {}),
    });
    const w = Math.max(...rows.map((r) => r.name.length));
    process.stdout.write(rows.map((r) => `${r.name.padEnd(w)}  ${r.value}`).join("\n") + "\n");
  } finally {
    await store.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch((e: unknown) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
