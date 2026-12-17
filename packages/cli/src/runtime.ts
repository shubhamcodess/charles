import { appendFile, readFile, writeFile, chmod } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataPaths, ensureDataDirs, SecretBox, type Settings } from "@kg/config";
import { createModelSuite, type ModelSuite } from "@kg/inference";
import { MemoryStore, Neo4jStore, QdrantVectorStore, withVectorStore, type KnowledgeStore } from "@kg/store";
import { loadPacks, type Packs } from "@kg/connectors";
import { Admin } from "@kg/admin";
import { JobRunner, MediaExpander, PRIORITY, SyncService, embedPending } from "@kg/pipeline";
import type { CanonicalDocument } from "@kg/connectors";
import { Ranker } from "@kg/ranking";
import { Channel, Ledger, Verifier, extractAndStoreClaims, mineConventions, type MiningReport } from "@kg/ledger";
import type { ToolContext } from "@kg/mcp-server";
import { WeightsFiles } from "./weights.js";

export interface Runtime {
  settings: Settings;
  store: KnowledgeStore;
  admin: Admin;
  models: ModelSuite;
  packs: Packs;
  sync: SyncService;
  ranker: Ranker;
  ledger: Ledger;
  channel: Channel;
  verifier: Verifier;
  jobs: JobRunner;
  paths: ReturnType<typeof dataPaths>;
  /** Re-mines commit and review conventions for a project (also run as a job after repository syncs). */
  mineConventions(projectId: string): Promise<MiningReport>;
  /** Learned ranking weights per project (kg rank learn --apply). */
  weights: WeightsFiles;
  audit?: ToolContext["audit"];
  close(): Promise<void>;
}

/** The master key comes from KG_MASTER_KEY, or from master.key in the data directory written by `init`. */
export async function resolveMasterKey(settings: Settings): Promise<string | undefined> {
  if (settings.masterKey) return settings.masterKey;
  const file = join(settings.dataDir, "master.key");
  return existsSync(file) ? (await readFile(file, "utf8")).trim() : undefined;
}

export async function writeMasterKey(settings: Settings): Promise<{ path: string; created: boolean }> {
  const file = join(settings.dataDir, "master.key");
  if (settings.masterKey || existsSync(file)) return { path: file, created: false };
  ensureDataDirs(settings.dataDir);
  await writeFile(file, `${SecretBox.generateKey()}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return { path: file, created: true };
}

/** Packs ship in the repository's packs/ folder; KG_PACKS_DIR overrides it. */
export function packsDir(): string {
  if (process.env.KG_PACKS_DIR) return resolve(process.env.KG_PACKS_DIR);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "packs"))) return join(dir, "packs");
    dir = dirname(dir);
  }
  return resolve("packs");
}

export async function openRuntime(settings: Settings, opts: { store?: KnowledgeStore; models?: ModelSuite } = {}): Promise<Runtime> {
  const paths = ensureDataDirs(settings.dataDir);
  const graph =
    opts.store ??
    (process.env.KG_STORE === "memory"
      ? new MemoryStore()
      : new Neo4jStore({ uri: settings.neo4j.uri, user: settings.neo4j.user, password: settings.neo4j.password, database: settings.neo4j.database }));
  await graph.init();
  // Past ~10M segments vectors move to a dedicated database; the graph keeps everything else.
  const store =
    settings.vectors.backend === "qdrant"
      ? withVectorStore(graph, new QdrantVectorStore({ url: settings.vectors.url, ...(settings.vectors.apiKey ? { apiKey: settings.vectors.apiKey } : {}) }))
      : graph;
  const masterKey = await resolveMasterKey(settings);
  const secretBox = masterKey ? new SecretBox(masterKey) : undefined;
  const admin = new Admin(store, secretBox, { enforcePermissions: settings.mode === "central" });
  const models = opts.models ?? createModelSuite(settings);
  const packs = await loadPacks(packsDir());
  const ledger = new Ledger(store, models.embedder, { hints: packs.decisionHints() });
  const media = settings.media.enabled
    ? new MediaExpander({ processor: models.media, transcriber: models.transcriber, vision: models.vision, dataDir: settings.dataDir, workDir: join(settings.dataDir, "media-work"), readFrom: settings.inference.mode === "fake" ? "original" : "blob", ...(settings.media.language ? { language: settings.media.language } : {}) })
    : undefined;
  // eslint-disable-next-line prefer-const
  let jobs: JobRunner;
  const sync: SyncService = new SyncService({
    store, secrets: admin, checkpointBox: secretBox, packs, converters: models.converters, embedder: models.embedder, mirrorsDir: paths.mirrors,
    ...(media ? { media, deferMedia: async (projectId: string, payload: { sourceId: string; doc: CanonicalDocument }) => void (await jobs.enqueue(projectId, "media", payload, PRIORITY.backfill)) } : {}),
    // Claims about code in new segments are extracted (cheap, rule-based) once they are embedded.
    // Checking them happens lazily, when a result is about to be served.
    afterIngest: async (projectId, segmentIds) => {
      await extractAndStoreClaims(store, projectId, segmentIds);
    },
  });
  const verifier = new Verifier({ store, codeGraphFor: (projectId) => sync.codeGraph(projectId), decisions: models.decisions });
  const weights = new WeightsFiles(paths.ranking);
  const ranker = new Ranker({
    ...(settings.mode === "local" ? { readPage: async (projectId, input, signal) => {
      const result = await sync.readPilot(projectId, input.sourceIds![0]!, input.pageId!, signal, input.mode !== "live");
      if (!result) return;
      const reader = new Ranker({ store: result.store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions, directReadSignal: signal });
      const pack = await reader.ask(projectId, { ...input, mode: "local_only" });
      signal.throwIfAborted();
      return { ...pack, coverage: { partialFields: result.partialFields, attempts: result.attempts } };
    } } : {}),
    store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions, weightsFor: (projectId) => weights.weights(projectId),
    verify: async (projectId, segmentIds, deadline) => verifier.verifySegments(projectId, segmentIds, { deadline }),
  });
  const channel = new Channel({ store, ledger, embedder: models.embedder, transcriber: models.transcriber, converters: models.converters, workDir: paths.channel, dataDir: settings.dataDir });
  jobs = new JobRunner(store, { log: (msg, data) => console.error(`[jobs] ${msg} ${JSON.stringify(data ?? {})}`) });
  const conventionalCommit = packs.conventionalCommit();
  const mine = (projectId: string) => mineConventions(store, projectId, models.embedder, conventionalCommit ? { conventionalCommit } : {});
  jobs.on("sync-source", async (job, signal) => {
    const sourceId = job.payload["sourceId"] as string;
    const report = await sync.syncSource(sourceId, { signal, full: !!job.payload["full"],
      localScheduled: settings.mode === "local" && job.payload["scheduled"] === true });
    ranker.invalidate(job.projectId);
    // New commits or review threads can change what the repository's conventions are.
    const kind = (await store.getSource(sourceId))?.kind;
    if (report.segmentsAdded && (kind === "git" || kind === "github")) await jobs.enqueue(job.projectId, "conventions", {}, PRIORITY.backfill);
  });
  jobs.on("conventions", async (job) => {
    await mine(job.projectId);
  });
  // Images, recordings and videos found by a sync: transcribe, read and describe, then ingest.
  jobs.on("media", async (job, signal) => {
    await sync.ingestMedia(job.payload["sourceId"] as string, job.payload["doc"] as CanonicalDocument, signal);
    ranker.invalidate(job.projectId);
  });
  // After a snapshot import made with another embedding model: embed what has no vector for ours.
  jobs.on("reembed", async (job, signal) => {
    await embedPending(store, models.embedder, job.projectId, { signal, dataDir: settings.dataDir });
    ranker.invalidate(job.projectId);
  });
  jobs.on("verify", async (job) => {
    await verifier.verifySegments(job.projectId, (job.payload["segmentIds"] as string[] | undefined) ?? []);
    ranker.invalidate(job.projectId);
  });
  const audit: ToolContext["audit"] | undefined = settings.audit
    ? (e) => {
        const day = new Date().toISOString().slice(0, 10);
        void appendFile(join(paths.audit, `${day}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`).catch(() => {});
      }
    : undefined;
  return {
    settings, store, admin, models, packs, sync, ranker, ledger, channel, verifier, jobs, paths, mineConventions: mine, weights,
    ...(audit ? { audit } : {}),
    async close() {
      await jobs.stop();
      await store.close();
    },
  };
}
