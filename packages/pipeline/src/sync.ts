import { existsSync } from "node:fs";
import { join } from "node:path";
import { now, type Source } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { DocumentConverter, Embedder } from "@kg/inference";
import { createConnector, GitConnector, silentLogger, type CanonicalDocument, type Connector, type ConnectorContext, type ConnectorLogger, type Packs } from "@kg/connectors";
import { McpCodeGraph, McpToolCaller, SourceScanCodeGraph, syncCodeRefs, type CodeGraph } from "@kg/linking";
import { Ingestor, IngestRun, artifactIdFor, idScope } from "./ingest.js";
import { embedPending } from "./embed.js";
import { fileSha256, MediaExpander } from "./media.js";

export const CODE_EXTENSIONS = new Set(["java", "kt", "kts", "scala", "ts", "tsx", "js", "jsx", "cs", "go", "py"]);

export interface SecretAccess {
  revealSecret(credentialId: string): Promise<string>;
  updateSecret(credentialId: string, plaintext: string): Promise<void>;
}

export interface SyncDeps {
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
  /** Runs after embedding with the segments this sync added (the decision ledger uses it). Returns a count for the report. */
  afterIngest?: (projectId: string, segmentIds: string[], signal?: AbortSignal) => Promise<number>;
  /** Reads images, recordings and videos. Without it, connectors skip media files. */
  media?: MediaExpander;
  /**
   * Queue media work instead of doing it during the sync (the runtime queues a heavy "media" job,
   * so a long recording never holds up text sources). Without it, media is expanded in line.
   */
  deferMedia?: (projectId: string, payload: { sourceId: string; doc: CanonicalDocument }) => Promise<void>;
}

export interface SyncReport {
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
  decisions?: number;
  /** Media files queued for the media job, or expanded in line. */
  media?: { queued: number; expanded: number; unchanged: number };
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

  async syncSource(sourceId: string, opts: { full?: boolean; signal?: AbortSignal } = {}): Promise<SyncReport> {
    const t0 = Date.now();
    const { store } = this.deps;
    const source = await store.getSource(sourceId);
    if (!source) throw new Error(`source not found: ${sourceId}`);
    const connector = this.deps.connectorFor?.(source) ?? createConnector(source, this.deps.packs);
    const ctx = this.context(source, opts.signal);
    try {
      const codeRefs = await this.refreshCodeRefs(source, connector, ctx);
      const run = await IngestRun.open(store, source.projectId);
      const cursor = opts.full ? undefined : source.cursor;
      const media = { queued: 0, expanded: 0, unchanged: 0 };
      for await (const event of connector.sync(ctx, cursor)) {
        if (opts.signal?.aborted) throw new Error("sync cancelled");
        if (event.type === "document" && event.doc.mediaPath && this.deps.media) {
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
      const terms = [...(codeRefs?.changedTerms ?? []), ...run.newTicketKeys];
      const relinked = terms.length ? await this.ingestor.relink(run, terms) : 0;
      const latest = (await store.getSource(source.id)) ?? source;
      const { lastError: _e, ...rest } = latest;
      await store.upsertSource({ ...rest, lastSyncAt: now() });
      const embedded = this.deps.embedder ? await embedPending(store, this.deps.embedder, source.projectId, { signal: opts.signal, ...(this.deps.media ? { dataDir: this.deps.media.d.dataDir } : {}) }) : 0;
      const decisions = this.deps.afterIngest && run.addedSegments.length ? await this.deps.afterIngest(source.projectId, run.addedSegments, opts.signal) : undefined;
      return { sourceId, ...run.stats, relinked, embedded, ...(decisions !== undefined ? { decisions } : {}), ...(media.queued + media.expanded + media.unchanged ? { media } : {}), ...(codeRefs ? { codeRefs: { added: codeRefs.added, removed: codeRefs.removed } } : {}), ms: Date.now() - t0 };
    } catch (e) {
      const latest = (await store.getSource(source.id)) ?? source;
      await store.upsertSource({ ...latest, lastError: String(e instanceof Error ? e.message : e).slice(0, 500) });
      throw e;
    }
  }

  private context(source: Source, signal?: AbortSignal): ConnectorContext {
    const { secrets } = this.deps;
    return {
      source,
      secret: async () => (source.credentialId ? secrets.revealSecret(source.credentialId) : undefined),
      updateSecret: source.credentialId ? (v) => secrets.updateSecret(source.credentialId!, v) : undefined,
      workDir: join(this.deps.mirrorsDir, source.id),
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
    const decisions = this.deps.afterIngest && run.addedSegments.length ? await this.deps.afterIngest(source.projectId, run.addedSegments, signal) : undefined;
    return { sourceId, ...run.stats, relinked: 0, embedded, ...(decisions !== undefined ? { decisions } : {}), media: { queued: 0, expanded: 1, unchanged: 0 }, ms: Date.now() - t0 };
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
