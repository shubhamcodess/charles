import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { createGunzip, createGzip } from "node:zlib";
import { InputError, now, type Instant, type Project } from "@kg/core";
import type { KnowledgeStore, SnapshotRecord } from "@kg/store";

/**
 * A snapshot is a folder:
 *
 *   manifest.json                  what is inside, which embedding models made the vectors
 *   records.jsonl.gz               project, sources, artifacts, segments, links, decisions, claims...
 *   embeddings/<n>.jsonl.gz        one file per embedding model and size
 *   blobs/...                      media files the segments point to (images, recordings)
 *
 * What never goes in: credentials, API keys, the code-graph pairing's key, query logs. Source
 * cursors stay, so whoever imports can sync the diffs from where the snapshot stopped, with their own
 * credentials. Import checks the embedding model: vectors from another model are left out and the
 * segments are queued to be embedded again locally.
 */
export const SNAPSHOT_FORMAT = 1;

export interface SnapshotManifest {
  format: number;
  createdAt: Instant;
  project: { id: string; name: string; organizationId: string };
  counts: Record<string, number>;
  embeddings: Array<{ model: string; dimensions: number; count: number; file: string }>;
  blobs: number;
  /** The code-graph server the project was paired with (url only; the key is never exported). */
  codeGraphUrl?: string;
}

export interface ExportOptions {
  /** Root that segment and artifact `blob` paths are relative to (the data directory). */
  blobRoot?: string;
  clock?: () => Instant;
}

export async function exportSnapshot(store: KnowledgeStore, projectId: string, dir: string, opts: ExportOptions = {}): Promise<SnapshotManifest> {
  if (existsSync(dir) && (await readdir(dir)).length) throw new InputError(`snapshot folder is not empty: ${dir}`);
  await mkdir(join(dir, "embeddings"), { recursive: true });
  const records = gzipWriter(join(dir, "records.jsonl.gz"));
  const vectors = new Map<string, { w: ReturnType<typeof gzipWriter>; model: string; dimensions: number; count: number; file: string }>();
  const counts: Record<string, number> = {};
  const blobs = new Set<string>();
  let project: Project | undefined;
  for await (const r of store.exportProject(projectId)) {
    if (r.type === "embedding") {
      const k = `${r.model}|${r.dimensions}`;
      let v = vectors.get(k);
      if (!v) {
        const file = `embeddings/${vectors.size}.jsonl.gz`;
        v = { w: gzipWriter(join(dir, file)), model: r.model, dimensions: r.dimensions, count: 0, file };
        vectors.set(k, v);
      }
      await v.w.write(JSON.stringify(r.data));
      v.count++;
      continue;
    }
    const clean = sanitize(r);
    if (clean.type === "project") project = clean.data;
    if ((clean.type === "segment" || clean.type === "artifact") && clean.data.blob) blobs.add(clean.data.blob);
    counts[clean.type] = (counts[clean.type] ?? 0) + 1;
    await records.write(JSON.stringify(clean));
  }
  await records.close();
  for (const v of vectors.values()) await v.w.close();
  if (!project) throw new InputError(`no project ${projectId}`);
  let copied = 0;
  if (opts.blobRoot) {
    const root = resolve(opts.blobRoot);
    for (const b of blobs) {
      const src = inside(root, b);
      if (!src || !existsSync(src)) continue;
      const dst = join(dir, "blobs", relative(root, src));
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(src, dst);
      copied++;
    }
  }
  const original = await store.getProject(projectId);
  const manifest: SnapshotManifest = {
    format: SNAPSHOT_FORMAT,
    createdAt: opts.clock?.() ?? now(),
    project: { id: project.id, name: project.name, organizationId: project.organizationId },
    counts,
    embeddings: [...vectors.values()].map(({ model, dimensions, count, file }) => ({ model, dimensions, count, file })),
    blobs: copied,
    ...(original?.codeGraph?.url ? { codeGraphUrl: original.codeGraph.url } : {}),
  };
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

/** Strip anything that unlocks an account. Records are re-checked here even if the store already did it. */
function sanitize(r: SnapshotRecord): SnapshotRecord {
  if (r.type === "project") {
    const { codeGraph: _drop, ...rest } = r.data;
    return { type: "project", data: rest };
  }
  if (r.type === "source") {
    const { credentialId: _drop, encryptedBackfill: _checkpoint, lastInventoryAt: _inventory, ...rest } = r.data;
    return { type: "source", data: rest };
  }
  return r;
}

export interface ImportOptions {
  /** The embedding model this installation uses. Vectors from any other model or size are dropped. */
  embedding?: { model: string; dimensions: number };
  /** Put the project under this organization (created if missing). Defaults to the snapshot's. */
  organizationId?: string;
  /** Replace a project with the same id. Without it, importing over an existing project fails. */
  replace?: boolean;
  blobRoot?: string;
}

export interface ImportReport {
  project: string;
  records: number;
  embeddings: { imported: number; dropped: number; droppedModels: string[] };
  /** Segments that have no vector for the local model; queue them for embedding. */
  needEmbedding: number;
  blobs: number;
}

export async function readManifest(dir: string): Promise<SnapshotManifest> {
  const m = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as SnapshotManifest;
  if (m.format !== SNAPSHOT_FORMAT) throw new InputError(`unsupported snapshot format ${m.format} (this build reads ${SNAPSHOT_FORMAT})`);
  return m;
}

export async function importSnapshot(store: KnowledgeStore, dir: string, opts: ImportOptions = {}): Promise<ImportReport> {
  const manifest = await readManifest(dir);
  const projectId = manifest.project.id;
  if (await store.getProject(projectId)) {
    if (!opts.replace) throw new InputError(`project ${projectId} already exists; import with replace to overwrite it`);
    await store.deleteProject(projectId);
  }
  const organizationId = opts.organizationId ?? manifest.project.organizationId;
  if (!(await store.listOrganizations()).some((o) => o.id === organizationId)) {
    await store.upsertOrganization({ id: organizationId, name: opts.organizationId ? organizationId : "Imported", createdAt: now() });
  }
  const records = await store.importRecords(
    (async function* () {
      for await (const line of gzipLines(join(dir, "records.jsonl.gz"))) {
        const r = sanitize(JSON.parse(line) as SnapshotRecord);
        if (r.type === "embedding") continue;
        if (r.type === "project") yield { type: "project", data: { ...r.data, organizationId } } as SnapshotRecord;
        else if (r.data.projectId !== projectId) throw new InputError("snapshot mixes projects");
        else yield r;
      }
    })(),
  );
  let imported = 0;
  let dropped = 0;
  const droppedModels: string[] = [];
  for (const e of manifest.embeddings) {
    const keep = !opts.embedding || (opts.embedding.model === e.model && opts.embedding.dimensions === e.dimensions);
    if (!keep) {
      dropped += e.count;
      droppedModels.push(`${e.model} (${e.dimensions})`);
      continue;
    }
    const batch: Array<{ segmentId: string; vector: number[] }> = [];
    for await (const line of gzipLines(join(dir, e.file))) {
      batch.push(JSON.parse(line));
      if (batch.length >= 500) await store.setEmbeddings(e.model, e.dimensions, batch.splice(0));
      imported++;
    }
    if (batch.length) await store.setEmbeddings(e.model, e.dimensions, batch);
  }
  let blobs = 0;
  if (opts.blobRoot && existsSync(join(dir, "blobs"))) {
    const root = resolve(opts.blobRoot);
    for (const f of await walk(join(dir, "blobs"))) {
      const dst = inside(root, relative(join(dir, "blobs"), f));
      if (!dst) continue;
      await mkdir(dirname(dst), { recursive: true });
      await copyFile(f, dst);
      blobs++;
    }
  }
  const needEmbedding = opts.embedding ? (await store.segmentsMissingEmbedding(projectId, opts.embedding.model, opts.embedding.dimensions, 1_000_000)).length : 0;
  return { project: projectId, records, embeddings: { imported, dropped, droppedModels }, needEmbedding, blobs };
}

/** Resolve a relative path under root; undefined if it would leave root. */
function inside(root: string, p: string): string | undefined {
  const full = resolve(root, p);
  return full.startsWith(root + sep) ? full : undefined;
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function gzipWriter(path: string) {
  const gz = createGzip();
  const out = createWriteStream(path);
  gz.pipe(out);
  return {
    async write(line: string) {
      if (!gz.write(line + "\n")) await once(gz, "drain");
    },
    async close() {
      gz.end();
      await once(out, "close");
    },
  };
}

async function* gzipLines(path: string): AsyncIterable<string> {
  const rl = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) if (line.trim()) yield line;
}

export { packDirectory, unpackArchive } from "./archive.js";
