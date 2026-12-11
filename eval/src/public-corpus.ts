import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { now, type Source, type SourceKind } from "@kg/core";
import { NativeConverter } from "@kg/inference";
import { GitConnector, silentLogger, type CanonicalDocument, type Connector, type ConnectorContext, type ConnectorLogger, type DocumentBlock } from "@kg/connectors";
import { scanSource } from "@kg/linking";
import type { Estate, EstateDocument } from "./corpus.js";

const DAY = 86_400_000;

/**
 * Builds an evaluation estate from public sources through the product's own connectors, so the
 * corpus is read the way a customer's would be. Each source keeps at most `limit` documents, newest
 * first; a source that fails is reported and the others still land.
 */
export interface CorpusSourceSpec {
  /** Estate source id; documents are named `{id}:...` unless `idOf` gives a better name. */
  id: string;
  kind: SourceKind;
  name: string;
  connector: Connector;
  root: Record<string, string>;
  secret?: string;
  /** Connector cursor to start from, e.g. only issues updated since a date. */
  cursor?: string;
  limit: number;
  keep?: (doc: CanonicalDocument) => boolean;
  idOf?: (doc: CanonicalDocument) => string | undefined;
  /** Scan source files of this git source for classes and methods (the thin lexicon). */
  code?: { extensions: string[]; methods: boolean; maxFiles?: number };
}

export interface PublicCorpusOptions {
  name: string;
  description: string;
  sources: CorpusSourceSpec[];
  fetch: typeof fetch;
  workDir: string;
  /** Import time; `daysAgo` is counted from here and every document also keeps its absolute time. */
  at?: number;
  /** Larger commit diffs are dropped (the message and file list stay). */
  maxDiffBytes?: number;
  log?: ConnectorLogger;
}

export interface SourceReport {
  id: string;
  documents: number;
  stopped: "limit" | "end" | "error";
  error?: string;
  symbols?: number;
  head?: string;
}

export interface PublicCorpusReport {
  name: string;
  importedAt: string;
  sources: SourceReport[];
  documents: number;
  tickets: number;
  symbols: number;
}

export async function importPublicCorpus(opts: PublicCorpusOptions): Promise<{ estate: Estate; report: PublicCorpusReport }> {
  const at = opts.at ?? Date.now();
  const log = opts.log ?? silentLogger;
  const estate: Estate = { name: opts.name, description: opts.description, sources: [], tickets: [], symbols: [], documents: [] };
  const report: PublicCorpusReport = { name: opts.name, importedAt: new Date(at).toISOString(), sources: [], documents: 0, tickets: 0, symbols: 0 };
  const ids = new Set<string>();
  const tickets = new Map<string, string>();

  for (const spec of opts.sources) {
    estate.sources.push({ id: spec.id, kind: spec.kind, name: spec.name });
    const source: Source = { id: spec.id, projectId: "corpus", kind: spec.kind, name: spec.name, route: spec.kind === "git" && spec.root.path ? "local" : "rest-token", root: spec.root, schedule: "manual", createdAt: now() };
    const ctx: ConnectorContext = {
      source, secret: async () => spec.secret, workDir: join(opts.workDir, spec.id), converters: [new NativeConverter()], fetch: opts.fetch, log,
    };
    const r: SourceReport = { id: spec.id, documents: 0, stopped: "end" };
    report.sources.push(r);
    log.info(`reading ${spec.name}`, { limit: spec.limit });
    try {
      for await (const e of spec.connector.sync(ctx, spec.cursor)) {
        if (e.type === "entities") {
          for (const t of e.entities) if (t.kind === "ticket" && t.name) tickets.set(t.key, t.name);
          continue;
        }
        if (e.type !== "document" || (spec.keep && !spec.keep(e.doc))) continue;
        const id = uniqueId(ids, spec.idOf?.(e.doc) ?? `${spec.id}:${e.doc.externalId}`);
        const d = estateDocument(e.doc, spec.id, id, at, opts.maxDiffBytes ?? 200_000);
        if (!d) continue;
        estate.documents.push(d);
        r.documents++;
        if (r.documents % 100 === 0) log.info(`${spec.name}: ${r.documents} documents`);
        if (r.documents >= spec.limit) {
          r.stopped = "limit";
          break;
        }
      }
      if (spec.code && spec.connector instanceof GitConnector) {
        const m = await spec.connector.mirror(ctx);
        r.head = m.head;
        r.symbols = 0;
        let files = 0;
        for await (const f of spec.connector.sourceFiles(ctx, new Set(spec.code.extensions))) {
          if (spec.code.maxFiles && ++files > spec.code.maxFiles) break;
          for (const s of scanSource(f)) {
            if (s.kind !== "class" && !(spec.code.methods && s.kind === "method")) continue;
            estate.symbols!.push({
              repo: s.repo, kind: s.kind === "method" ? "method" : "class", fqn: s.fqn, name: s.name, path: f.path,
              ...(s.member ? { member: s.member } : {}), ...(s.kind === "method" ? { params: s.params ?? "" } : {}),
              ...(s.lineStart ? { lineStart: s.lineStart } : {}), ...(s.lineEnd ? { lineEnd: s.lineEnd } : {}),
            });
            r.symbols++;
          }
        }
      }
    } catch (err) {
      r.stopped = "error";
      r.error = err instanceof Error ? err.message.slice(0, 300) : String(err);
      log.warn(`${spec.name} stopped`, { error: r.error });
    }
  }
  estate.tickets = [...tickets].map(([key, name]) => ({ key, name })).sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
  report.documents = estate.documents.length;
  report.tickets = estate.tickets.length;
  report.symbols = estate.symbols!.length;
  return { estate, report };
}

function uniqueId(seen: Set<string>, id: string): string {
  let out = id;
  for (let i = 2; seen.has(out); i++) out = `${id}~${i}`;
  seen.add(out);
  return out;
}

function heading(doc: CanonicalDocument, b: DocumentBlock): string {
  const path = b.headingPath.filter((h) => h && h !== doc.title);
  if (path.length) return path.join(" › ");
  return b.kind === "comment" && b.author ? `Comment by ${b.author}` : "";
}

/** One connector document as an estate document; undefined when it has no text. */
export function estateDocument(doc: CanonicalDocument, sourceId: string, id: string, at: number, maxDiffBytes = 200_000): EstateDocument | undefined {
  const sections = doc.blocks.filter((b) => b.text.trim()).map((b) => ({ heading: heading(doc, b), text: b.text.trim() }));
  if (!sections.length) return undefined;
  const when = doc.updatedAt ?? doc.createdAt;
  const key = typeof doc.metadata?.key === "string" ? doc.metadata.key : undefined;
  return {
    id, source: sourceId, kind: doc.kind, title: doc.title,
    daysAgo: when ? Math.max(0, Math.round((at - Date.parse(when)) / DAY)) : 0,
    sections,
    ...(when ? { at: when } : {}),
    ...(doc.url ? { url: doc.url } : {}),
    ...(doc.authors.length ? { authors: doc.authors } : {}),
    ...(key ? { key } : {}),
    ...(doc.commit && doc.kind === "commit" ? { commit: doc.commit } : {}),
    ...(doc.diff && Buffer.byteLength(doc.diff) <= maxDiffBytes ? { diff: doc.diff } : {}),
  };
}

/** A fetch that leaves at least `gapMs` between requests to the same host (public servers). */
export function politeFetch(inner: typeof fetch, gapMs: number): typeof fetch {
  const next = new Map<string, number>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const t = Date.now();
    const at = Math.max(t, next.get(url.host) ?? 0);
    next.set(url.host, at + gapMs);
    if (at > t) await new Promise((r) => setTimeout(r, at - t));
    return inner(input, init);
  }) as typeof fetch;
}

/** Write the estate, the import report and, if there is none yet, an empty golden set. */
export async function writePublicCorpus(dir: string, estate: Estate, report: PublicCorpusReport): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "estate.json"), JSON.stringify(estate));
  await writeFile(join(dir, "import.json"), JSON.stringify(report, null, 2) + "\n");
  await writeFile(join(dir, "golden.json"), JSON.stringify({ corpus: estate.name, questions: [] }, null, 2) + "\n", { flag: "wx" }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
}
