import { existsSync } from "node:fs";
import { join } from "node:path";
import { now, sha256, type Job, type Source } from "@kg/core";
import { retryDelay, SourceCooldown } from "@kg/connectors";
import { MemoryStore, type KnowledgeStore } from "@kg/store";
import type { DocumentConverter, Embedder } from "@kg/inference";
import { createConnector, GitConnector, silentLogger, type CanonicalDocument, type Connector, type ConnectorContext, type ConnectorLogger, type Packs } from "@kg/connectors";
import { McpCodeGraph, McpToolCaller, SourceScanCodeGraph, syncCodeRefs, type CodeGraph } from "@kg/linking";
import { Ingestor, IngestRun, artifactIdFor, idScope } from "./ingest.js";
import { embedPending } from "./embed.js";
import { fileSha256, MediaExpander } from "./media.js";
import { DEFAULT_SEGMENTER } from "./segmenter.js";

const processingVersions = { jira: 1, confluence: 1, redaction: 1, segmentation: 1 };

function processingFingerprint(source: Source): string | undefined {
  if (source.kind !== "confluence" && source.kind !== "jira") return undefined;
  return sha256(JSON.stringify([source.kind, source.route, processingVersions[source.kind], processingVersions.redaction,
    processingVersions.segmentation, DEFAULT_SEGMENTER]));
}

export const CODE_EXTENSIONS = new Set(["java", "kt", "kts", "scala", "ts", "tsx", "js", "jsx", "cs", "go", "py"]);

export interface SecretAccess {
  revealSecret(credentialId: string): Promise<string>;
  updateSecret(credentialId: string, plaintext: string): Promise<void>;
}

export interface SyncDeps {
  checkpointBox?: { encrypt(value: string): string; decrypt(value: string): string };
  store: KnowledgeStore;
  secrets: SecretAccess;
  packs: Packs;
  converters: DocumentConverter[];
  embedder?: Embedder;
  /** Data directory root for mirrors and unpacked exports. */
  mirrorsDir: string;
  fetch?: typeof fetch;
  log?: ConnectorLogger;
  /** Override connector creation (tests). */
  connectorFor?: (source: Source) => Connector;
  /** Override code-graph access for a paired project (tests). */
  codeGraphFor?: (projectId: string) => Promise<CodeGraph | undefined>;
  /** Runs after embedding with the segments this sync added (claim extraction uses it). */
  afterIngest?: (projectId: string, segmentIds: string[], signal?: AbortSignal) => Promise<void>;
  /** Reads images, recordings and videos. Without it, connectors skip media files. */
  media?: MediaExpander;
  /**
   * Queue media work instead of doing it during the sync (the runtime queues a heavy "media" job,
   * so a long recording never holds up text sources). Without it, media is expanded in line.
   */
  deferMedia?: (projectId: string, payload: { sourceId: string; doc: CanonicalDocument }) => Promise<void>;
  /** Limits for putting failed media jobs back in the queue on a normal sync (D-082). */
  mediaRetry?: Partial<MediaRetryPolicy>;
}

/**
 * When a media job that failed (or was cut off by a shutdown) is queued again by a normal sync.
 * A failed job waits `backoffMs`, doubled for every attempt after the first, and is given up after
 * `maxAttempts` claims; `kg sync --full` sends the file again as a new job with a fresh count.
 */
export interface MediaRetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

export const MEDIA_RETRY: MediaRetryPolicy = { maxAttempts: 3, backoffMs: 5 * 60_000 };

export interface SyncReport {
  connectorFetches?: number;
  sourceId: string;
  documents: number;
  unchanged: number;
  segmentsAdded: number;
  segmentsKept: number;
  segmentsRetracted: number;
  tombstoned: number;
  redactions: number;
  links: number;
  relinked: number;
  embedded: number;
  codeRefs?: { added: number; removed: number };
  /** Media files queued for the media job, or expanded in line; `retried` counts failed media jobs queued again. */
  media?: { queued: number; expanded: number; unchanged: number; retried?: number };
  ms: number;
}

/**
 * Runs one source end to end: refresh code references when they changed, stream the connector's
 * changes through the ingestor (cursor checkpoints are saved as they arrive), re-match segments that
 * mention new names, and embed new segments.
 */
export class SyncService {
  readonly ingestor: Ingestor;
  constructor(private readonly deps: SyncDeps) {
    this.ingestor = new Ingestor(deps.store);
  }

  async readPilot(projectId: string, sourceId: string, pageId: string, signal: AbortSignal, missingOnly = false) {
    const source = await this.deps.store.getSource(sourceId);
    if (!source || source.projectId !== projectId || source.kind !== "confluence" || source.route !== "rest-token" ||
        source.root.liveRead !== "true" || source.root.scopeMode !== "single" || source.root.pageId !== pageId || !source.credentialId) return;
    if (missingOnly) {
      const id = artifactIdFor(projectId, idScope(source.kind, source.id, source.root), `page:${pageId}`);
        const existing = await this.deps.store.getArtifact(id);
        if (existing && (existing.sourceId !== source.id || existing.status !== "live" || existing.metadata?.ingestPending ||
          existing.visibility === "unknown" || existing.visibility === "restricted" || existing.acl?.length ||
          existing.metadata?.processingFingerprint === processingFingerprint(source))) return;
    }
    const connector = this.deps.connectorFor?.(source) ?? createConnector(source, this.deps.packs);
    if (!connector.readPage) return;
    const ctx = this.context(source, signal);
    delete ctx.updateSecret;
    delete ctx.media;
    delete ctx.priorImages;
    signal.throwIfAborted();
    const attempts = this.trackRequests(ctx, 4);
    const doc = await connector.readPage(ctx, pageId);
    signal.throwIfAborted();
    if (doc.externalId !== `page:${pageId}` || doc.kind !== "page") return;
    const transient = new MemoryStore();
    await transient.upsertSource(source);
    const run = await IngestRun.open(transient, projectId);
    await new Ingestor(transient).ingest(run, source, doc);
    signal.throwIfAborted();
    if (this.deps.embedder) await embedPending(transient, this.deps.embedder, projectId, { signal });
    const current = await this.deps.store.getSource(sourceId);
    if (!current || current.scopeGeneration !== source.scopeGeneration || current.credentialId !== source.credentialId || current.root.liveRead !== "true") return;
    signal.throwIfAborted();
    return { store: transient, attempts: attempts(), partialFields: doc.partialFields ?? [] };
  }

  private trackRequests(ctx: ConnectorContext, limit = Infinity) {
    const { store } = this.deps;
    const { source } = ctx;
    const transport = ctx.fetch;
    let connectorFetches = 0;
    const atlassian = source.kind === "jira" || source.kind === "confluence";
    // A malformed address must surface as the connector's own error inside the sync, not throw here.
    const origin = (() => { try { return source.root.baseUrl ? new URL(source.root.baseUrl).origin : undefined; } catch { return undefined; } })();
    const site = atlassian ? sha256(origin ?? (source.root.siteId || source.id)) : undefined;
    ctx.fetch = async (input, init) => {
      if (site) {
        const until = await store.siteCooldown(site);
        if (until && until > now()) throw new SourceCooldown(until);
      }
      ctx.signal?.throwIfAborted();
      if (connectorFetches >= limit) throw new Error("Read attempt limit reached");
      connectorFetches++;
      const response = await transport(input, Number.isFinite(limit) ? { ...init, redirect: "error", signal: ctx.signal ?? null } : init);
      if (site && response.status === 429) {
        const wait = retryDelay(response.headers) || 5_000;
        const until = new Date(Date.now() + wait + Math.floor(Math.random() * 500)).toISOString();
        const deadline = await store.siteCooldown(site, until);
        await response.body?.cancel();
        throw new SourceCooldown(deadline ?? until);
      }
      return response;
    };
    return () => connectorFetches;
  }

  async syncSource(sourceId: string, opts: { full?: boolean; signal?: AbortSignal; localScheduled?: boolean; backfillDelta?: boolean } = {}): Promise<SyncReport> {
    const t0 = Date.now();
    const { store } = this.deps;
    const source = await store.getSource(sourceId);
    if (!source) throw new Error(`source not found: ${sourceId}`);
    if (opts.backfillDelta) {
      if (opts.full || source.route !== "rest-token" || !source.encryptedBackfill || !this.deps.checkpointBox ||
          (source.kind !== "jira" && source.kind !== "confluence") || source.root.boardId || source.root.scopeMode === "single") {
        throw new Error("Delta requires a paused REST backfill");
      }
      const running = await store.listJobs(source.projectId, ["running"]);
      if (running.some(job => job.kind === "sync-source" && job.payload.sourceId === source.id)) throw new Error("Source sync already running");
    }
    const connector = this.deps.connectorFor?.(source) ?? createConnector(source, this.deps.packs);
    const ctx = this.context(source, opts.signal);
    const attempts = this.trackRequests(ctx);
    const atlassian = source.kind === "jira" || source.kind === "confluence";
    let expected = source;
    let invalidBackfill = false;
    try {
      const codeRefs = await this.refreshCodeRefs(source, connector, ctx);
      const run = await IngestRun.open(store, source.projectId);
      if (atlassian) run.staging = { embedder: this.deps.embedder, signal: opts.signal, dataDir: this.deps.media?.d.dataDir };
      const fingerprint = processingFingerprint(source);
      run.processingFingerprint = fingerprint;
      const rebuild = fingerprint !== undefined && fingerprint !== source.processingFingerprint;
      let cursor = opts.full || rebuild ? undefined : source.cursor;
      let saveDelta: ((cursor: string) => Promise<void>) | undefined;
        const inventoryMinutes = Number(source.root.inventoryIntervalMinutes);
        const inventoryAge = t0 - Date.parse(source.lastInventoryAt ?? "");
        if (opts.localScheduled && cursor && source.kind === "confluence" && source.route === "rest-token" &&
            (source.root.scopeMode === "space" || source.root.scopeMode === "tree") && !source.root.label && !source.root.cql &&
          !source.lastError && !source.encryptedBackfill && Number.isSafeInteger(inventoryMinutes) && inventoryMinutes > 0 &&
          inventoryMinutes <= 1440 && inventoryAge >= 0 && inventoryAge < inventoryMinutes * 60_000) ctx.deltaOnly = true;
        let reconciled = false;
      const media: NonNullable<SyncReport["media"]> = { queued: 0, expanded: 0, unchanged: 0 };
      const mediaSeen = new Set<string>();
      let checkpoint: string | undefined;
      const partialFields = new Set(source.partialFields ?? []);
      let relinked = 0;
      let embedded = 0;
      const finishPage = async (changedTerms: string[] = []) => {
        const terms = [...changedTerms, ...run.newTicketKeys];
        if (terms.length) relinked += await this.ingestor.relink(run, terms);
        if (this.deps.embedder) embedded += await embedPending(store, this.deps.embedder, source.projectId, { signal: opts.signal, ...(this.deps.media ? { dataDir: this.deps.media.d.dataDir } : {}) });
        if (this.deps.afterIngest && run.addedSegments.length) await this.deps.afterIngest(source.projectId, [...run.addedSegments], opts.signal);
        opts.signal?.throwIfAborted();
        run.newTicketKeys.clear();
        run.addedSegments.length = 0;
      };
      const box = this.deps.checkpointBox;
      if (box && atlassian && !cursor && !opts.full && !source.root.boardId && source.root.scopeMode !== "single") {
        const binding = sha256(JSON.stringify([source.projectId, source.id, source.createdAt, source.scopeGeneration, source.route, source.credentialId, source.root, fingerprint]));
        let resume: NonNullable<ConnectorContext["atlassianBackfill"]>["resume"];
        let startedAt: string | undefined = new Date(t0).toISOString();
        let deltaSince: string | undefined;
        if (source.encryptedBackfill) {
          try {
            const saved = JSON.parse(box.decrypt(source.encryptedBackfill));
            if (saved.binding === binding && saved.expires > Date.now() && typeof saved.token === "string" && saved.token) {
              for (const field of saved.partialFields) partialFields.add(field);
              startedAt = Number.isFinite(Date.parse(saved.startedAt)) ? saved.startedAt : undefined;
              deltaSince = saved.deltaSince;
              resume = { token: saved.token, newest: saved.newest, processed: saved.processed, total: saved.total };
              if (opts.backfillDelta && startedAt) {
                const field = source.kind === "jira" ? "updated" : "lastModified";
                const since = deltaSince ?? startedAt;
                cursor = JSON.stringify({ [field]: since });
                ctx.deltaOnly = true;
                saveDelta = async value => {
                  const observed = Date.parse(JSON.parse(value)[field]);
                  if (!Number.isFinite(observed)) throw new Error("Invalid delta watermark");
                  const next = new Date(Math.max(Date.parse(since), Math.min(observed, t0))).toISOString();
                  const encryptedBackfill = box.encrypt(JSON.stringify({ ...saved, deltaSince: next, partialFields: [...partialFields] }));
                  if (!await store.replaceSourceIfCurrent(source, { ...source, encryptedBackfill })) throw new Error("Source changed during delta");
                };
              }
            }
          } catch {
            resume = undefined;
          }
        }
        ctx.atlassianBackfill = { resume, invalidate: () => { invalidBackfill = true; }, save: async (token, newest, processed, total) => {
          await finishPage();
          const encryptedBackfill = box.encrypt(JSON.stringify({ binding, token, newest, processed, total, startedAt, deltaSince, partialFields: [...partialFields], expires: Date.now() + 3_600_000 }));
          const next = { ...expected, encryptedBackfill };
          if (!await store.replaceSourceIfCurrent(expected, next)) throw new Error("Source changed during backfill");
          expected = next;
        } };
      }
      if (opts.backfillDelta) {
        if (!saveDelta) throw new Error("No valid paused backfill checkpoint; resume normal sync first");
        delete ctx.atlassianBackfill;
      }
      let staleIssue: string | undefined;
      for await (const event of connector.sync(ctx, cursor)) {
        if (opts.signal?.aborted) throw new Error("sync cancelled");
        if (opts.backfillDelta && (event.type === "inventory" || event.type === "deleted")) throw new Error("Delta cannot reconcile inventory");
        if (atlassian) {
          const current = await store.getSource(sourceId);
          if (!current || current.scopeGeneration !== source.scopeGeneration || current.credentialId !== source.credentialId ||
              current.encryptedBackfill !== expected.encryptedBackfill) throw new Error("Source scope changed during sync");
          if (event.type === "entities" && staleIssue) {
            event.entities = event.entities.filter(entity => entity.kind !== "ticket" || entity.key !== staleIssue);
            staleIssue = undefined;
            if (!event.entities.length) continue;
          }
          if (event.type === "document" && (opts.backfillDelta || ctx.atlassianBackfill?.resume)) {
            staleIssue = undefined;
            const doc = event.doc;
            const id = artifactIdFor(source.projectId, idScope(source.kind, source.id, source.root), doc.externalId);
            const existing = await store.getArtifact(id);
            if (existing?.sourceId === source.id && existing.updatedAt && doc.updatedAt && Date.parse(existing.updatedAt) > Date.parse(doc.updatedAt)) {
              if (doc.kind === "issue") staleIssue = doc.externalId.slice("issue:".length);
              continue;
            }
          }
          if (event.type === "cursor") { checkpoint = event.cursor; continue; }
          if (event.type === "inventory" && source.kind === "confluence" && source.route === "rest-token") {
            if (ctx.deltaOnly) throw new Error("Unexpected inventory during delta sync");
            reconciled = event.externalIds.length > 0;
          }
          if (event.type === "document") for (const field of event.doc.partialFields ?? []) partialFields.add(field);
        }
        if (event.type === "document" && event.doc.mediaPath && this.deps.media) {
          mediaSeen.add(event.doc.externalId);
          const state = await this.mediaState(source, event.doc);
          if (state === "unchanged") {
            run.stats.documents++;
            run.stats.unchanged++;
            media.unchanged++;
          } else if (this.deps.deferMedia) {
            await this.deps.deferMedia(source.projectId, { sourceId: source.id, doc: event.doc });
            media.queued++;
          } else {
            const expanded = await this.deps.media.expand(event.doc, opts.signal);
            await this.ingestor.ingest(run, source, expanded.doc);
            media.expanded++;
          }
          continue;
        }
        await this.ingestor.apply(run, source, event);
      }
      // The cursor has moved past files whose media job failed, so only this step reads them again.
      // A full sync sends every file anyway.
      if (!opts.full && !opts.backfillDelta && this.deps.media && this.deps.deferMedia) {
        const retried = await this.retryFailedMedia(source, mediaSeen);
        if (retried) media.retried = retried;
      }
      await finishPage(codeRefs?.changedTerms);
      if (saveDelta) {
        if (!checkpoint) throw new Error("Missing delta watermark");
        await saveDelta(checkpoint);
        return { sourceId, ...run.stats, relinked, embedded: embedded + run.stagedEmbeddings, connectorFetches: attempts(), ms: Date.now() - t0 };
      }
      const latest = atlassian ? expected : await store.getSource(source.id);
      if (!latest || latest.scopeGeneration !== source.scopeGeneration) throw new Error("Source scope changed during sync");
      const { lastError: _e, encryptedBackfill: _backfill, ...rest } = latest;
      const completedAt = now();
      const completed = { ...rest, lastSyncAt: completedAt, ...(checkpoint !== undefined ? { cursor: checkpoint } : {}),
        ...(fingerprint ? { processingFingerprint: fingerprint } : {}),
        ...(reconciled ? { lastInventoryAt: new Date(t0).toISOString() } : {}),
        ...(atlassian ? { lastRun: { documents: run.stats.documents, unchanged: run.stats.unchanged, requests: attempts(),
            partialFields: [...partialFields].sort(), scopeGeneration: source.scopeGeneration ?? 0, completedAt } } : {}) };
          if (!await store.replaceSourceIfCurrent(latest, completed)) throw new Error("Source changed during sync");
      return { sourceId, ...run.stats, relinked, embedded: embedded + run.stagedEmbeddings, connectorFetches: attempts(), ...(media.queued + media.expanded + media.unchanged + (media.retried ?? 0) ? { media } : {}), ...(codeRefs ? { codeRefs: { added: codeRefs.added, removed: codeRefs.removed } } : {}), ms: Date.now() - t0 };
    } catch (e) {
      if (e instanceof SourceCooldown || opts.backfillDelta) throw e;
      const latest = atlassian ? expected : await store.getSource(source.id);
      if (latest && latest.scopeGeneration === source.scopeGeneration) {
        const failed = { ...latest, lastError: String(e instanceof Error ? e.message : e).slice(0, 500) };
        if (invalidBackfill) delete failed.encryptedBackfill;
        await store.replaceSourceIfCurrent(latest, failed);
      }
      throw e;
    }
  }

  private context(source: Source, signal?: AbortSignal): ConnectorContext {
    const { secrets } = this.deps;
    const fingerprint = processingFingerprint(source);
    const compatibleOwners = new Map<string, boolean>([[source.id, true]]);
    return {
      source,
      secret: async () => (source.credentialId ? secrets.revealSecret(source.credentialId) : undefined),
      updateSecret: source.credentialId ? (v) => secrets.updateSecret(source.credentialId!, v) : undefined,
      workDir: join(this.deps.mirrorsDir, source.id),
      missingPages: async externalIds => {
        const scope = idScope(source.kind, source.id, source.root);
        const ids = externalIds.map(externalId => artifactIdFor(source.projectId, scope, externalId));
        const artifacts = await this.deps.store.getArtifacts(ids);
        const complete = new Set<string>();
        for (const artifact of artifacts) {
            if (artifact.status !== "live" || artifact.metadata?.ingestPending === true ||
              (artifact.sourceId === source.id && artifact.metadata?.processingFingerprint !== fingerprint)) continue;
          if (!compatibleOwners.has(artifact.sourceId) && source.root.siteId && source.credentialId) {
            const owner = await this.deps.store.getSource(artifact.sourceId);
            compatibleOwners.set(artifact.sourceId, Boolean(owner && owner.projectId === source.projectId && owner.kind === source.kind &&
              owner.root.siteId === source.root.siteId && owner.credentialId === source.credentialId && owner.route === source.route));
          }
          if (compatibleOwners.get(artifact.sourceId)) complete.add(artifact.externalId);
        }
        return externalIds.filter(externalId => !complete.has(externalId));
      },
      priorImages: async (externalId) => {
        const id = artifactIdFor(source.projectId, idScope(source.kind, source.id, source.root), externalId);
        const prior = new Map<string, string>();
        const seen = new Set<string>();
        const artifact = await this.deps.store.getArtifact(id);
        if (artifact?.sourceId !== source.id || artifact.status !== "live") return prior;
        for (const segment of await this.deps.store.listSegmentsByArtifact(id)) {
          const key = segment.locator.imageFingerprint;
          if (!key || segment.modality !== "image" || segment.sourceId !== source.id) continue;
          if (seen.has(key) || segment.status !== "live") prior.delete(key);
          else prior.set(key, segment.text);
          seen.add(key);
        }
        return prior;
      },
      converters: this.deps.converters,
      ...(this.deps.media ? { media: { processor: this.deps.media.d.processor, transcriber: this.deps.media.d.transcriber, vision: this.deps.media.d.vision } } : {}),
      fetch: this.deps.fetch ?? fetch,
      log: this.deps.log ?? silentLogger,
      ...(signal ? { signal } : {}),
    };
  }

  /** A media file whose bytes match what is already ingested is not read again (transcription is expensive). */
  private async mediaState(source: Source, doc: CanonicalDocument): Promise<"unchanged" | "changed"> {
    const id = artifactIdFor(source.projectId, idScope(source.kind, source.id, source.root), doc.externalId);
    const existing = await this.deps.store.getArtifact(id);
    if (!existing || existing.status !== "live" || !existing.metadata?.["mediaSha"] || !doc.mediaPath) return "changed";
    return existing.metadata["mediaSha"] === (await fileSha256(doc.mediaPath)) ? "unchanged" : "changed";
  }

  /**
   * Put this source's failed or interrupted media jobs back in the queue. Only the newest job per
   * file counts, so a file queued again since (it changed, or a full sync sent it) is left to that
   * job. Files that are gone, already ingested, out of attempts or still backing off are skipped.
   * The job keeps its id and attempt count; the last error moves to `payload.lastError`.
   */
  private async retryFailedMedia(source: Source, seen: Set<string>): Promise<number> {
    const { store } = this.deps;
    const policy = { ...MEDIA_RETRY, ...this.deps.mediaRetry };
    const latest = new Map<string, Job>();
    for (const j of await store.listJobs(source.projectId, ["queued", "running", "failed", "cancelled"])) {
      if (j.kind !== "media" || j.payload["sourceId"] !== source.id) continue;
      const doc = j.payload["doc"] as CanonicalDocument | undefined;
      if (!doc?.externalId) continue;
      const cur = latest.get(doc.externalId);
      if (!cur || cur.createdAt < j.createdAt || (cur.createdAt === j.createdAt && cur.id < j.id)) latest.set(doc.externalId, j);
    }
    const at = Date.now();
    let retried = 0;
    for (const [externalId, job] of latest) {
      if (seen.has(externalId) || (job.state !== "failed" && job.state !== "cancelled")) continue;
      const doc = job.payload["doc"] as CanonicalDocument;
      // A shutdown is not the file's fault: it is retried at once and costs no attempt.
      const interrupted = job.state === "cancelled";
      const attempts = interrupted ? Math.max(0, job.attempts - 1) : job.attempts;
      if (attempts >= policy.maxAttempts) continue;
      const wait = interrupted ? 0 : policy.backoffMs * 2 ** Math.max(0, attempts - 1);
      if (job.finishedAt && at - Date.parse(job.finishedAt) < wait) continue;
      if (!doc.mediaPath || !existsSync(doc.mediaPath)) continue;
      if ((await this.mediaState(source, doc)) === "unchanged") continue;
      const { error, finishedAt: _f, startedAt: _s, ...rest } = job;
      await store.enqueueJob({ ...rest, state: "queued", attempts, payload: { ...job.payload, ...(error ? { lastError: error } : {}) } });
      retried++;
    }
    return retried;
  }

  /** The media job: read one queued file and ingest it like any other document. */
  async ingestMedia(sourceId: string, doc: CanonicalDocument, signal?: AbortSignal): Promise<SyncReport> {
    const t0 = Date.now();
    const { store } = this.deps;
    if (!this.deps.media) throw new Error("no media models configured");
    const source = await store.getSource(sourceId);
    if (!source) throw new Error(`source not found: ${sourceId}`);
    // The file may have changed or gone since it was queued; the next sync will see that.
    if (!doc.mediaPath || !existsSync(doc.mediaPath)) return { sourceId, documents: 0, unchanged: 0, segmentsAdded: 0, segmentsKept: 0, segmentsRetracted: 0, tombstoned: 0, redactions: 0, links: 0, relinked: 0, embedded: 0, ms: Date.now() - t0 };
    if ((await this.mediaState(source, doc)) === "unchanged") {
      return { sourceId, documents: 1, unchanged: 1, segmentsAdded: 0, segmentsKept: 0, segmentsRetracted: 0, tombstoned: 0, redactions: 0, links: 0, relinked: 0, embedded: 0, media: { queued: 0, expanded: 0, unchanged: 1 }, ms: Date.now() - t0 };
    }
    const expanded = await this.deps.media.expand(doc, signal);
    const run = await IngestRun.open(store, source.projectId);
    await this.ingestor.ingest(run, source, expanded.doc);
    const embedded = this.deps.embedder ? await embedPending(store, this.deps.embedder, source.projectId, { signal, dataDir: this.deps.media.d.dataDir }) : 0;
    if (this.deps.afterIngest && run.addedSegments.length) await this.deps.afterIngest(source.projectId, run.addedSegments, signal);
    return { sourceId, ...run.stats, relinked: 0, embedded, media: { queued: 0, expanded: 1, unchanged: 0 }, ms: Date.now() - t0 };
  }

  /**
   * Paired project: read symbols from the code-graph MCP server when its commits moved.
   * Unpaired git source: scan source files in the mirror for a thinner lexicon.
   */
  private async refreshCodeRefs(source: Source, connector: Connector, ctx: ConnectorContext) {
    const graph = await this.codeGraph(source.projectId);
    if (graph) {
      const repos = await graph.repositories();
      const stored = await this.deps.store.listCodeRefs(source.projectId);
      const seen = new Map(stored.filter((r) => r.exists).map((r) => [r.repo, r.lastSeenCommit]));
      const moved = repos.some((r) => !seen.has(r.repo) || (r.commit && seen.get(r.repo) !== r.commit));
      return moved ? syncCodeRefs(this.deps.store, source.projectId, graph) : undefined;
    }
    if (source.kind === "git" && connector instanceof GitConnector) {
      const { repo, head } = await connector.mirror(ctx);
      const stored = await this.deps.store.listCodeRefs(source.projectId, repo);
      if (stored.some((r) => r.exists && r.lastSeenCommit === head)) return undefined;
      const scan = new SourceScanCodeGraph(() => connector.sourceFiles(ctx, CODE_EXTENSIONS));
      return syncRepoCodeRefs(this.deps.store, source.projectId, scan, repo);
    }
    return undefined;
  }

  /** The paired code graph of a project, if it has one. Verification uses it too. */
  async codeGraph(projectId: string): Promise<CodeGraph | undefined> {
    if (this.deps.codeGraphFor) return this.deps.codeGraphFor(projectId);
    const p = await this.deps.store.getProject(projectId);
    if (!p?.codeGraph) return undefined;
    const key = await this.deps.secrets.revealSecret(p.codeGraph.credentialId);
    return new McpCodeGraph(new McpToolCaller(p.codeGraph.url, key), this.deps.packs.codeGraphRelations());
  }
}

/** syncCodeRefs limited to one repository, so scanning one git source never marks other repos gone. */
async function syncRepoCodeRefs(store: KnowledgeStore, projectId: string, graph: CodeGraph, repo: string) {
  const scoped: KnowledgeStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "listCodeRefs") return (pid: string) => target.listCodeRefs(pid, repo);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return syncCodeRefs(scoped, projectId, graph);
}
