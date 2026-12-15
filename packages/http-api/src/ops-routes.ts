import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline as streamPipeline } from "node:stream/promises";
import { InputError, type QueryLog, type Viewer } from "@kg/core";
import { VisibilityCheck } from "@kg/ledger";
import { PRIORITY } from "@kg/pipeline";
import { DEFAULT_WEIGHTS, learnWeights, type LearnReport, type RankWeights } from "@kg/ranking";
import { exportSnapshot, importSnapshot, packDirectory, unpackArchive } from "@kg/snapshot";
import { HANDLED, HttpError, page, paging, route, type Route } from "./router.js";
import type { HttpApiDeps } from "./server.js";

/** Learned ranking weights as the command line keeps them (one file per project). */
export interface WeightsStore {
  get(projectId: string): { weights: RankWeights; appliedAt: string; pairs: number; queries: number; heldOut: LearnReport["heldOut"] } | undefined;
  weights(projectId: string): RankWeights | undefined;
  apply(projectId: string, r: LearnReport): Promise<unknown>;
  reset(projectId: string): Promise<void>;
}

export interface SnapshotSettings {
  /** The embedding model of this installation; vectors from another model are dropped on import. */
  embedding?: { model: string; dimensions: number };
  /** The data directory segment and artifact blob paths are relative to. */
  blobRoot: string;
  /** Where uploads and exports are unpacked and packed for a moment. */
  workDir: string;
}

const LEARN_LOGS = 5000;

/** Ranking weights, the query log and snapshots: what `kg rank`, `kg snapshot` do, over HTTP. */
export function opsRoutes(deps: HttpApiDeps): Route[] {
  const { store, ranker } = deps;
  const weights = () => {
    if (!deps.weights) throw new HttpError(501, "learned ranking weights are not available on this server");
    return deps.weights;
  };
  const snapshots = () => {
    if (!deps.snapshots) throw new HttpError(501, "snapshots are not available on this server");
    return deps.snapshots;
  };
  const learn = async (projectId: string) => learnWeights(await store.listQueryLogs(projectId, LEARN_LOGS), weights().weights(projectId) ?? DEFAULT_WEIGHTS);

  return [
    route("GET", "/api/v1/rank", "read", { tag: "Ranking", summary: "The ranking weights in use", description: "Learned weights when some were applied, the defaults otherwise; the defaults are always included to compare against." }, async ({ projectId }) => {
      const a = weights().get(projectId);
      return a ? { learned: true, ...a, defaults: DEFAULT_WEIGHTS } : { learned: false, weights: DEFAULT_WEIGHTS, defaults: DEFAULT_WEIGHTS };
    }),
    route("POST", "/api/v1/rank/learn", "admin", { tag: "Ranking", summary: "Propose weights from feedback (dry run)", description: "Fits weights to the helpful and unhelpful marks in the query log and reports how they do on held-out pairs. Changes nothing." }, async ({ projectId }) => learn(projectId)),
    route("POST", "/api/v1/rank/apply", "admin", { tag: "Ranking", summary: "Learn and apply weights", description: "Applies only a recommended proposal; 409 otherwise." }, async ({ projectId }) => {
      const r = await learn(projectId);
      if (!r.recommended) throw new HttpError(409, `not applied: ${r.reason}`);
      await weights().apply(projectId, r);
      ranker.invalidate(projectId);
      return { applied: true, report: r };
    }),
    route("POST", "/api/v1/rank/reset", "admin", { tag: "Ranking", summary: "Go back to the default weights" }, async ({ projectId }) => {
      await weights().reset(projectId);
      ranker.invalidate(projectId);
      return { learned: false, weights: DEFAULT_WEIGHTS, defaults: DEFAULT_WEIGHTS };
    }),

    // The query log is what ranking learns from. Result ids the caller may not see are left out.
    route("GET", "/api/v1/queries", "admin", { tag: "Ranking", summary: "The query log, newest first", query: { limit: "integer, at most 200 (default 50)", offset: "integer" } }, async ({ projectId, query, viewer }) => {
      const p = paging(query);
      const all = (await store.listQueryLogs(projectId, LEARN_LOGS)).sort((a, b) => b.at.localeCompare(a.at));
      const one = page(all, p);
      const ids = [...new Set(one.items.flatMap((q) => [...q.resultIds, ...(q.helpful ?? []), ...(q.unhelpful ?? [])]))];
      const seen = await visibleIds(deps, ids, viewer);
      const keep = (xs: string[] | undefined) => (xs ?? []).filter((id) => seen.has(id));
      return { ...one, items: one.items.map(({ features: _f, ...q }: QueryLog) => ({ ...q, resultIds: keep(q.resultIds), helpful: keep(q.helpful), unhelpful: keep(q.unhelpful) })) };
    }),

    // A snapshot holds the whole project whatever a viewer may see, so only the operator handles one,
    // and never in central mode, where the operator reads content as a viewer with no principals.
    route("GET", "/api/v1/admin/projects/:id/snapshot", "operator", { tag: "Snapshots", summary: "Download a project snapshot", description: "A tar of the snapshot folder: records, vectors and media, never credentials, keys or query logs.", produces: "application/x-tar" }, async ({ res, params }) => {
      if (deps.operator?.central) throw new HttpError(403, "snapshots of a central server are taken on the server with kg snapshot export");
      const s = snapshots();
      const project = await deps.admin.project(params.id!);
      await mkdir(s.workDir, { recursive: true });
      const tmp = await mkdtemp(join(s.workDir, "export-"));
      try {
        const dir = join(tmp, "snapshot");
        await exportSnapshot(store, project.id, dir, { blobRoot: s.blobRoot });
        res.writeHead(200, {
          "content-type": "application/x-tar",
          "content-disposition": `attachment; filename="${project.id}-${new Date().toISOString().slice(0, 10)}.tar"`,
          "cache-control": "no-store",
        });
        await streamPipeline(packDirectory(dir), res);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
      return HANDLED;
    }),
    route("POST", "/api/v1/admin/snapshots", "operator", {
      tag: "Snapshots", summary: "Import a project snapshot",
      description: "Upload a tar made by the download route. Vectors from another embedding model are left out and those segments are queued to be embedded again.",
      query: { org: "string, put the project under this organization", replace: "boolean, replace a project with the same id" },
      upload: "application/x-tar",
    }, async ({ req, query }) => {
      if (deps.operator?.central) throw new HttpError(403, "snapshots are imported on a central server with kg snapshot import");
      const s = snapshots();
      await mkdir(s.workDir, { recursive: true });
      const tmp = await mkdtemp(join(s.workDir, "import-"));
      try {
        const archive = join(tmp, "upload.tar");
        const max = deps.maxUploadBytes ?? 2 * 1024 ** 3;
        let size = 0;
        req.on("data", (c: Buffer) => {
          size += c.length;
          if (size > max) req.destroy(new HttpError(413, "upload too large"));
        });
        await streamPipeline(req, createWriteStream(archive));
        const dir = join(tmp, "snapshot");
        await unpackArchive(archive, dir, max * 4);
        let r;
        try {
          r = await importSnapshot(store, dir, {
            blobRoot: s.blobRoot,
            ...(s.embedding ? { embedding: s.embedding } : {}),
            ...(query.get("org") ? { organizationId: query.get("org")! } : {}),
            ...(query.get("replace") === "true" ? { replace: true } : {}),
          });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new InputError("the archive has no snapshot manifest");
          if (e instanceof InputError && /already exists/.test(e.message)) throw new HttpError(409, e.message);
          throw e;
        }
        const reembed = r.needEmbedding ? await deps.jobs.enqueue(r.project, "reembed", {}, PRIORITY.backfill) : undefined;
        ranker.invalidate(r.project);
        return { ...r, ...(reembed ? { reembedJobId: reembed.id } : {}) };
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }),
  ];
}

/** In central mode only ids the viewer may read: segments and artifacts by their source, anything else left out. */
async function visibleIds(deps: HttpApiDeps, ids: string[], viewer: Viewer | undefined): Promise<Set<string>> {
  if (!viewer) return new Set(ids);
  const check = new VisibilityCheck(deps.store, viewer);
  const segs = await check.visibleSegments(ids.filter((id) => id.startsWith("seg_")));
  const out = new Set<string>(segs);
  for (const id of ids) if (id.startsWith("art_") && (await check.artifactVisible(id))) out.add(id);
  return out;
}
