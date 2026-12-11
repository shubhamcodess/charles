import {
  DEFAULT_AUTHORITY, FOREVER, now, partialAuthority, sha256, stableId,
  type Artifact, type CodeRef, type Entity, type Instant, type Link, type Segment, type Source,
} from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { CanonicalDocument, ConnectorEvent } from "@kg/connectors";
import { Lexicon, changeLinks, extractTicketKeys, lexiconLinks, loadLexicon, lexiconEntriesForEntity, parseUnifiedDiff, type DiffFile } from "@kg/linking";
import { redactSecrets } from "./redact.js";
import { DEFAULT_SEGMENTER, segmentDocument, type SegmenterOptions } from "./segmenter.js";

/**
 * Artifact ids are stable per project and source family, not per source, so the same page read
 * through REST, MCP or an export keeps its id (and its history) when a source switches route,
 * and a PR can point at a commit ingested by another source without a lookup.
 */
export function idScope(kind: Source["kind"], sourceId: string, root: Record<string, string> = {}): string {
  if (kind === "git" || kind === "github") return "code";
  if (kind === "confluence" || kind === "jira") return kind;
  if (kind === "upload" && (root.product === "confluence" || root.product === "jira")) return root.product;
  return sourceId;
}

export function artifactIdFor(projectId: string, scope: string, externalId: string): string {
  return stableId("art", projectId, scope, externalId);
}

export function entityIdFor(projectId: string, kind: Entity["kind"], key: string): string {
  return stableId("ent", projectId, kind, key);
}

/** Per-run state: the lexicon, known tickets and cached code references. */
export class IngestRun {
  private codeRefCache = new Map<string, Promise<CodeRef[]>>();
  private titleIndex?: Promise<Map<string, string>>;
  readonly newTicketKeys = new Set<string>();
  /** Segment ids added in this run, for later passes such as decision scanning. */
  readonly addedSegments: string[] = [];
  readonly stats = { documents: 0, unchanged: 0, segmentsAdded: 0, segmentsKept: 0, segmentsRetracted: 0, tombstoned: 0, redactions: 0, links: 0 };

  constructor(
    readonly store: KnowledgeStore,
    readonly projectId: string,
    public lexicon: Lexicon,
    readonly tickets: Map<string, string>,
  ) {}

  static async open(store: KnowledgeStore, projectId: string): Promise<IngestRun> {
    const lexicon = await loadLexicon(store, projectId);
    const tickets = new Map((await store.listEntities(projectId, ["ticket"])).map((e) => [e.key, e.id]));
    return new IngestRun(store, projectId, lexicon, tickets);
  }

  get projectKeys(): Set<string> {
    return new Set([...this.tickets.keys()].map((k) => k.split("-")[0]!));
  }

  codeRefs(repo: string): Promise<CodeRef[]> {
    let p = this.codeRefCache.get(repo);
    if (!p) {
      p = this.store.listCodeRefs(this.projectId, repo).then((rs) => rs.filter((r) => r.exists));
      this.codeRefCache.set(repo, p);
    }
    return p;
  }

  resetCodeRefs(): void {
    this.codeRefCache.clear();
  }

  titles(): Promise<Map<string, string>> {
    this.titleIndex ??= this.store.listArtifacts(this.projectId, { kinds: ["page"] }).then((as) => new Map(as.map((a) => [a.title.toLowerCase(), a.id])));
    return this.titleIndex;
  }
}

export interface IngestResult {
  artifactId: string;
  status: "unchanged" | "created" | "updated";
  added: string[];
  kept: string[];
  retracted: string[];
}

export class Ingestor {
  constructor(
    private readonly store: KnowledgeStore,
    private readonly opts: { segmenter?: SegmenterOptions; clock?: () => Instant } = {},
  ) {}

  private now(): Instant {
    return this.opts.clock?.() ?? now();
  }

  /** Apply one connector event. */
  async apply(run: IngestRun, source: Source, event: ConnectorEvent): Promise<void> {
    switch (event.type) {
      case "document":
        await this.ingest(run, source, event.doc);
        return;
      case "deleted":
        await this.tombstone(run, source, event.externalId);
        return;
      case "inventory":
        await this.tombstoneMissing(run, source, new Set(event.externalIds));
        return;
      case "entities":
        await this.upsertEntities(run, event.entities);
        return;
      case "cursor":
        await this.store.upsertSource({ ...((await this.store.getSource(source.id)) ?? source), cursor: event.cursor });
        return;
    }
  }

  /**
   * Normalize → segment → redact → write → link, idempotent by content hash. Unchanged segments keep
   * their ids, vectors and links; new ones are inserted; dropped ones get a record-time end and stay
   * readable as history, with PREVIOUS_VERSION links from their replacements.
   */
  async ingest(run: IngestRun, source: Source, raw: CanonicalDocument): Promise<IngestResult> {
    run.stats.documents++;
    const doc = this.redact(run, raw);
    const scope = idScope(source.kind, source.id, source.root);
    const artifactId = artifactIdFor(run.projectId, scope, doc.externalId);
    const contentHash = sha256(JSON.stringify({ t: doc.title, k: doc.kind, u: doc.url, b: doc.blocks.map((b) => [b.headingPath, b.text, b.locator ?? null]), r: doc.references ?? [], a: doc.acl ?? [], ...(doc.blob ? { m: doc.blob } : {}) }));
    const existing = await this.store.getArtifact(artifactId);
    if (existing && existing.contentHash === contentHash && existing.status === "live") {
      run.stats.unchanged++;
      return { artifactId, status: "unchanged", added: [], kept: [], retracted: [] };
    }

    const at = this.now();
    const partial = [...new Set([...(doc.partialFields ?? []), ...(source.partialFields ?? [])])];
    const authority = partialAuthority(DEFAULT_AUTHORITY[doc.kind], partial);
    const artifact: Artifact = {
      id: artifactId, projectId: run.projectId, sourceId: source.id, kind: doc.kind, externalId: doc.externalId, title: doc.title, authors: doc.authors,
      version: (existing?.version ?? 0) + 1, contentHash, status: "live", authority, recordedAt: at,
      ...(doc.url ? { url: doc.url } : {}), ...(doc.createdAt ? { createdAt: doc.createdAt } : {}), ...(doc.updatedAt ? { updatedAt: doc.updatedAt } : {}),
      ...(doc.acl?.length ? { acl: doc.acl } : {}), ...(doc.repo ? { repo: doc.repo } : {}), ...(doc.blob ? { blob: doc.blob } : {}),
      metadata: { ...(doc.metadata ?? {}), ...(partial.length ? { partialFields: partial } : {}), ...(doc.commit ? { commit: doc.commit } : {}) },
    };
    await this.store.upsertArtifact(artifact);

    // Segments: ids from content, so unchanged text keeps its id.
    const drafts = segmentDocument(doc, this.opts.segmenter ?? DEFAULT_SEGMENTER);
    const seen = new Map<string, number>();
    const validFrom = doc.updatedAt ?? doc.createdAt ?? at;
    const prev = existing ? await this.store.listSegmentsByArtifact(artifactId) : [];
    const prevById = new Map(prev.map((s) => [s.id, s]));
    const next: Segment[] = drafts.map((d) => {
      const h = sha256(`${d.modality}\n${d.embedText}`);
      const n = seen.get(h) ?? 0;
      seen.set(h, n + 1);
      const id = stableId("seg", artifactId, h, n);
      const old = prevById.get(id);
      return {
        id, projectId: run.projectId, sourceId: source.id, artifactId, kind: doc.kind, ordinal: d.ordinal, modality: d.modality, text: d.text, embedText: d.embedText,
        locator: { ...d.locator, ...(doc.commit && !d.locator.commit && doc.kind !== "commit" ? { commit: doc.commit } : {}) },
        contentHash: h, tokenCount: d.tokenCount, authority, status: "live", verification: old?.verification ?? "unverified",
        validFrom: old?.validFrom ?? d.at ?? validFrom, validTo: FOREVER, recordedAt: old?.recordedAt ?? at, recordEnd: FOREVER,
        ...(old?.verifiedAt ? { verifiedAt: old.verifiedAt } : {}), ...(old?.priors ? { priors: old.priors } : {}), ...(doc.repo ? { repo: doc.repo } : {}), ...(d.blob ? { blob: d.blob } : {}),
      };
    });
    const nextIds = new Set(next.map((s) => s.id));
    const added = next.filter((s) => !prevById.has(s.id));
    const kept = next.filter((s) => prevById.has(s.id));
    const retracted = prev.filter((s) => !nextIds.has(s.id));
    await this.store.upsertSegments(next);
    // Replaced text stops being true when the new version was written, and stops being current now.
    for (const s of retracted) await this.store.patchSegments([s.id], { recordEnd: at, validTo: validFrom > s.validFrom && validFrom < at ? validFrom : at });
    run.stats.segmentsAdded += added.length;
    for (const a of added) run.addedSegments.push(a.id);
    run.stats.segmentsKept += kept.length;
    run.stats.segmentsRetracted += retracted.length;

    // Links.
    const links: Link[] = [];
    const link = (type: Link["type"], from: string, to: string, method: Link["method"], confidence: number, evidence?: string, commit?: string): void => {
      links.push({ id: stableId("lnk", from, type, to, method), projectId: run.projectId, type, from, to, method, confidence, createdAt: at, ...(evidence ? { evidence } : {}), ...(commit ? { commit } : {}) });
    };
    // Version chain: a new segment replaces a retracted one at the same place.
    for (const s of added) {
      const old = retracted.find((r) => JSON.stringify(r.locator.headingPath ?? []) === JSON.stringify(s.locator.headingPath ?? []));
      if (old) link("PREVIOUS_VERSION", s.id, old.id, "structural", 1);
    }
    // Reading order.
    await this.store.deleteLinksFrom(next.map((s) => s.id), ["NEXT"]);
    for (let i = 0; i + 1 < next.length; i++) link("NEXT", next[i]!.id, next[i + 1]!.id, "structural", 1);
    // Mentions and tickets for new segments (kept ones keep their links).
    for (const s of added) links.push(...this.segmentLinks(run, s));
    // Artifact-level references.
    await this.store.deleteLinksFrom([artifactId], ["LINKS_TO", "REFERENCES_TICKET", "DESCRIBES"]);
    const titles = doc.references?.some((r) => r.type === "artifact" && r.externalId.startsWith("title:")) ? await run.titles() : undefined;
    for (const r of doc.references ?? []) {
      if (r.type === "ticket") {
        for (const key of extractTicketKeys(r.key, run.projectKeys)) {
          const to = run.tickets.get(key);
          if (to) link("REFERENCES_TICKET", artifactId, to, "source-link", 0.99, key);
        }
      } else if (r.type === "artifact") {
        const to = r.externalId.startsWith("title:")
          ? titles?.get(r.externalId.slice(6).toLowerCase())
          : artifactIdFor(run.projectId, r.sourceKind ? idScope(r.sourceKind as Source["kind"], source.id) : scope, r.externalId);
        if (to && to !== artifactId) link("LINKS_TO", artifactId, to, "source-link", 0.99, r.externalId);
      }
    }
    if (doc.kind === "issue" && typeof doc.metadata?.key === "string") {
      const ticketId = entityIdFor(run.projectId, "ticket", doc.metadata.key);
      link("DESCRIBES", artifactId, ticketId, "source-link", 1, doc.metadata.key);
    }
    // Git chain: commit diffs → methods; review threads → the code they comment on.
    if (doc.repo && added.length) {
      if (doc.diff && doc.kind === "commit") {
        const refs = await run.codeRefs(doc.repo);
        links.push(...changeLinks({ projectId: run.projectId, from: next[0]!.id, repo: doc.repo, diff: parseUnifiedDiff(doc.diff), refs, ...(doc.commit ? { commit: doc.commit } : {}) }));
      }
      for (const s of added) {
        const { path, lineStart, lineEnd } = s.locator;
        if (doc.kind !== "review-thread" || !path) continue;
        const refs = await run.codeRefs(doc.repo);
        const diff: DiffFile[] = [{ path, status: "modified", ranges: lineStart && lineEnd ? [[lineStart, lineEnd]] : [] }];
        const out = changeLinks({ projectId: run.projectId, from: s.id, repo: doc.repo, diff, refs, type: "REVIEWS", ...(doc.commit ? { commit: doc.commit } : {}) });
        links.push(...(out.length ? out : refs.filter((r) => r.kind === "file" && r.path === path).map((r) => ({ id: stableId("lnk", s.id, "REVIEWS", r.id, "git-chain"), projectId: run.projectId, type: "REVIEWS" as const, from: s.id, to: r.id, method: "git-chain" as const, confidence: 0.8, evidence: path, createdAt: at }))));
      }
    }
    await this.store.upsertLinks(links);
    run.stats.links += links.length;
    return { artifactId, status: existing ? "updated" : "created", added: added.map((s) => s.id), kept: kept.map((s) => s.id), retracted: retracted.map((s) => s.id) };
  }

  /** Lexicon mentions and ticket references found in one segment's text. */
  segmentLinks(run: IngestRun, s: Segment): Link[] {
    const out = lexiconLinks(s, run.lexicon);
    for (const key of extractTicketKeys(s.text, run.projectKeys)) {
      const to = run.tickets.get(key);
      if (to && !(s.kind === "issue" && s.text.startsWith(`${key}:`))) {
        out.push({ id: stableId("lnk", s.id, "REFERENCES_TICKET", to, "lexicon"), projectId: run.projectId, type: "REFERENCES_TICKET", from: s.id, to, method: "lexicon", confidence: 0.98, evidence: key, createdAt: now() });
      }
    }
    return out;
  }

  /**
   * Re-match segments that mention names whose meaning changed (new or removed code symbols, new
   * tickets). Candidates come from full-text search, so only affected segments are touched.
   */
  async relink(run: IngestRun, terms: string[], perTerm = 500): Promise<number> {
    const ids = new Set<string>();
    for (const t of terms) for (const hit of await this.store.textSearch(run.projectId, t, perTerm)) ids.add(hit.id);
    if (ids.size === 0) return 0;
    const segs = await this.store.getSegments([...ids]);
    await this.store.deleteLinksFrom([...ids], ["MENTIONS", "REFERENCES_TICKET"], ["lexicon"]);
    const links = segs.flatMap((s) => this.segmentLinks(run, s));
    await this.store.upsertLinks(links);
    return segs.length;
  }

  /** The artifact is gone at the source: hide it from current answers, keep it as history. */
  async tombstone(run: IngestRun, source: Source, externalId: string): Promise<void> {
    const id = artifactIdFor(run.projectId, idScope(source.kind, source.id, source.root), externalId);
    const a = await this.store.getArtifact(id);
    if (!a || a.status === "deleted") return;
    const at = this.now();
    await this.store.upsertArtifact({ ...a, status: "deleted", recordedAt: at });
    const segs = await this.store.listSegmentsByArtifact(id);
    if (segs.length) await this.store.patchSegments(segs.map((s) => s.id), { validTo: at, status: "removed" });
    run.stats.tombstoned++;
  }

  /** Tombstone this source's artifacts that a full listing no longer contains. */
  async tombstoneMissing(run: IngestRun, source: Source, live: Set<string>): Promise<void> {
    // An empty listing is far more likely a glitch than a wiped space: never mass-delete on it.
    if (live.size === 0) return;
    // Only artifacts of the families this listing covers (a git listing names files, not commits).
    const families = new Set([...live].map((x) => x.split(":")[0]));
    for (const a of await this.store.listArtifacts(run.projectId, { sourceId: source.id })) {
      if (a.status !== "live" || live.has(a.externalId) || !families.has(a.externalId.split(":")[0])) continue;
      await this.tombstone(run, source, a.externalId);
    }
  }

  async upsertEntities(run: IngestRun, entities: Array<Omit<Entity, "id" | "projectId">>): Promise<void> {
    const rows: Entity[] = entities.map((e) => ({ ...e, id: entityIdFor(run.projectId, e.kind, e.key), projectId: run.projectId }));
    await this.store.upsertEntities(rows);
    for (const e of rows) {
      if (e.kind === "ticket" && !run.tickets.has(e.key)) {
        run.tickets.set(e.key, e.id);
        run.newTicketKeys.add(e.key);
      }
      if (e.kind !== "ticket") for (const entry of lexiconEntriesForEntity(e)) run.lexicon.add(entry);
    }
  }

  private redact(run: IngestRun, doc: CanonicalDocument): CanonicalDocument {
    let n = 0;
    const blocks = doc.blocks.map((b) => {
      const r = redactSecrets(b.text);
      n += Object.values(r.counts).reduce((a, c) => a + c, 0);
      return r.text === b.text ? b : { ...b, text: r.text };
    });
    const diff = doc.diff ? redactSecrets(doc.diff).text : undefined;
    run.stats.redactions += n;
    return { ...doc, blocks, ...(diff !== undefined ? { diff } : {}) };
  }
}
