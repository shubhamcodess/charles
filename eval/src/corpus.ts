import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { now, type Source, type SourceKind } from "@kg/core";
import type { Embedder } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { StaticCodeGraph, codeSymbol, syncCodeRefs } from "@kg/linking";
import type { CanonicalDocument } from "@kg/connectors";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";

const DAY = 86_400_000;

export interface EstateDocument {
  id: string;
  source: string;
  kind: CanonicalDocument["kind"];
  title: string;
  daysAgo: number;
  sections: Array<{ heading: string; text: string }>;
  key?: string;
  commit?: string;
  diff?: string;
  /** A later revision of another document: same page, re-ingested with new text (its old text becomes history). */
  editOf?: string;
  /** Absolute time of this version; wins over `daysAgo` (imported corpora are fixed in time). */
  at?: string;
  url?: string;
  authors?: string[];
}

export interface Estate {
  name: string;
  description?: string;
  sources: Array<{ id: string; kind: SourceKind; name: string }>;
  tickets?: Array<{ key: string; name: string }>;
  symbols?: Array<{ repo: string; kind: "class" | "method"; fqn: string; name: string; member?: string; params?: string; path: string; lineStart?: number; lineEnd?: number }>;
  documents: EstateDocument[];
}

export interface GoldenQuestion {
  id: string;
  question: string;
  /** Document id → grade (2 answers it, 1 helps). */
  relevant: Record<string, number>;
  /** Documents that are out of date for this question and must not outrank the current answer. */
  stale?: string[];
  /** Code-graph node ids or symbol keys an agent would pass along with the question. */
  anchors?: string[];
  note?: string;
}

export interface GoldenSet {
  corpus: string;
  questions: GoldenQuestion[];
}

export async function loadCorpus(dir: string): Promise<{ estate: Estate; golden: GoldenSet }> {
  const estate = JSON.parse(await readFile(join(dir, "estate.json"), "utf8")) as Estate;
  const golden = JSON.parse(await readFile(join(dir, "golden.json"), "utf8")) as GoldenSet;
  const ids = new Set(estate.documents.map((d) => d.id));
  for (const q of golden.questions) {
    for (const id of [...Object.keys(q.relevant), ...(q.stale ?? [])]) {
      if (!ids.has(id)) throw new Error(`golden question ${q.id} names unknown document ${id}`);
    }
  }
  return { estate, golden };
}

/**
 * Ingest an estate into a project through the real pipeline (segmenting, linking, embedding).
 * Returns document id → artifact id, so judgments can be checked against ranked artifacts.
 */
export async function buildEstate(
  store: KnowledgeStore,
  embedder: Embedder,
  estate: Estate,
  projectId = "eval",
  at = Date.now(),
  /** Filled with segment id → document id for the segments each document added (revisions share an artifact). */
  segmentsOut?: Map<string, string>,
): Promise<Map<string, string>> {
  await store.init();
  await store.upsertOrganization({ id: "eval-org", name: "Evaluation", createdAt: now() });
  await store.upsertProject({ id: projectId, organizationId: "eval-org", name: estate.name, createdAt: now() });
  const sources = new Map<string, Source>();
  for (const s of estate.sources) {
    const src: Source = { id: `${projectId}-${s.id}`, projectId, kind: s.kind, name: s.name, route: "local", root: {}, schedule: "manual", createdAt: now() };
    sources.set(s.id, src);
    await store.upsertSource(src);
  }
  const repo = estate.symbols?.[0]?.repo;
  if (estate.symbols?.length) {
    await syncCodeRefs(store, projectId, new StaticCodeGraph(estate.symbols.map((s) => codeSymbol({ ...s, commit: "head" }))));
  }
  const ingestor = new Ingestor(store);
  const run = await IngestRun.open(store, projectId);
  if (estate.tickets?.length) await ingestor.upsertEntities(run, estate.tickets.map((t) => ({ kind: "ticket", key: t.key, name: t.name })));
  const ids = new Map<string, string>();
  for (const d of estate.documents) {
    const source = sources.get(d.source);
    if (!source) throw new Error(`document ${d.id} names unknown source ${d.source}`);
    const when = d.at ?? new Date(at - d.daysAgo * DAY).toISOString();
    const doc: CanonicalDocument = {
      externalId: `${d.kind}:${d.editOf ?? d.id}`, kind: d.kind, title: d.title, authors: d.authors?.length ? d.authors : ["eval"], createdAt: when, updatedAt: when,
      ...(d.url ? { url: d.url } : {}),
      blocks: d.sections.map((s) => ({ headingPath: d.kind === "commit" ? [d.title] : [d.title, s.heading], text: s.text })),
      ...(d.key ? { metadata: { key: d.key } } : {}),
      ...(d.commit ? { commit: d.commit, repo } : {}),
      ...(d.diff ? { diff: d.diff } : {}),
    };
    const before = run.addedSegments.length;
    await ingestor.ingest(run, source, doc);
    for (const segId of run.addedSegments.slice(before)) segmentsOut?.set(segId, d.id);
    const art = await store.findArtifact(projectId, source.id, doc.externalId);
    if (!art) throw new Error(`document ${d.id} was not stored`);
    ids.set(d.id, art.id);
  }
  await embedPending(store, embedder, projectId);
  return ids;
}
