import { NotFoundError, type Job, type JobKind, type JobState } from "@kg/core";
import { JOB_LEASE } from "@kg/pipeline";
import { ownSource } from "./content-routes.js";
import { HttpError, page, paging, route, strs, type Route } from "./router.js";
import type { HttpApiDeps } from "./server.js";

const STATES: JobState[] = ["queued", "running", "done", "failed", "cancelled"];
const KINDS: JobKind[] = ["sync-source", "embed", "media", "verify", "relink", "reembed", "conventions"];

/**
 * A job as callers see it: the claim token stays inside (it lets a process finish the job), the
 * lease is shown as the time it runs out, and the media document a job carries is cut to its name.
 */
export function publicJob(j: Job, leaseMs = JOB_LEASE.leaseMs) {
  const { claimId: _c, payload, ...rest } = j;
  const doc = payload["doc"] as { title?: string; externalId?: string } | undefined;
  const shown = doc ? { ...payload, doc: { title: doc.title, externalId: doc.externalId } } : payload;
  const leaseUntil = j.state === "running" && j.heartbeatAt ? new Date(Date.parse(j.heartbeatAt) + leaseMs).toISOString() : undefined;
  return { ...rest, payload: shown, ...(leaseUntil ? { leaseUntil } : {}) };
}

function oneOf<T extends string>(values: string[], allowed: T[], name: string): T[] {
  for (const v of values) if (!(allowed as string[]).includes(v)) throw new HttpError(400, `${name} must be among ${allowed.join(", ")}`);
  return values as T[];
}

const newestFirst = (a: Job, b: Job) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

/** Jobs paged and filtered, cancel and retry, and a source's sync history (D-082, D-086). */
export function jobRoutes(deps: HttpApiDeps): Route[] {
  const { store } = deps;
  const ownJob = async (projectId: string, id: string) => {
    const j = await store.getJob(id);
    if (!j || j.projectId !== projectId) throw new NotFoundError("job", id);
    return j;
  };

  return [
    route(
      "GET",
      "/api/v1/jobs",
      "read",
      { tag: "Jobs", summary: "Jobs, newest first, paged and filtered", query: { state: "string, comma separated: queued|running|done|failed|cancelled", kind: "string, comma separated", source: "string, source id", limit: "number (default 50, max 200)", offset: "number" } },
      async ({ projectId, query }) => {
        const states = oneOf(strs(query.get("state")), STATES, "state");
        const kinds = oneOf(strs(query.get("kind")), KINDS, "kind");
        const source = query.get("source");
        const all = (await store.listJobs(projectId, states))
          .filter((j) => (!kinds.length || kinds.includes(j.kind)) && (!source || j.payload["sourceId"] === source))
          .sort(newestFirst);
        const p = page(all, paging(query));
        // How many jobs are in each state under the same kind and source filters, for the state tabs.
        const counts: Record<string, number> = Object.fromEntries(STATES.map((st) => [st, 0]));
        for (const j of await store.listJobs(projectId)) if ((!kinds.length || kinds.includes(j.kind)) && (!source || j.payload["sourceId"] === source)) counts[j.state] = (counts[j.state] ?? 0) + 1;
        return { ...p, items: p.items.map((j) => publicJob(j)), counts };
      },
    ),
    route("GET", "/api/v1/jobs/:id", "read", { tag: "Jobs", summary: "One job: state, attempts, notBefore, lease, error" }, async ({ projectId, params }) => publicJob(await ownJob(projectId, params.id!))),
    route("POST", "/api/v1/jobs/:id/cancel", "write", { tag: "Jobs", summary: "Cancel a queued job (409 once a process has claimed it)" }, async ({ projectId, params }) => {
      const j = await ownJob(projectId, params.id!);
      if (!(await store.cancelQueuedJob(j.id))) throw new HttpError(409, `job ${j.id} is ${(await store.getJob(j.id))?.state ?? j.state}; only a queued job can be cancelled`);
      return publicJob((await store.getJob(j.id))!);
    }),
    route("POST", "/api/v1/jobs/:id/retry", "write", { tag: "Jobs", summary: "Run a failed or cancelled job again, as new (attempts start over)" }, async ({ projectId, params }) => {
      const j = await ownJob(projectId, params.id!);
      if (j.state !== "failed" && j.state !== "cancelled") throw new HttpError(409, `job ${j.id} is ${j.state}; only a failed or cancelled job can be retried`);
      // One sync per source at a time, as when a sync is queued by hand.
      if (j.kind === "sync-source") {
        const busy = (await store.listJobs(projectId, ["queued", "running"])).some((x) => x.kind === "sync-source" && x.payload["sourceId"] === j.payload["sourceId"]);
        if (busy) throw new HttpError(409, "a sync for this source is already queued or running");
      }
      const next = await store.retryJob(j.id);
      if (!next) throw new HttpError(409, `job ${j.id} changed state meanwhile`);
      return publicJob(next);
    }),
    route(
      "GET",
      "/api/v1/sources/:id/history",
      "read",
      { tag: "Sources", summary: "A source's last sync, last error and its sync jobs, newest first", query: { limit: "number (default 20, max 200)", offset: "number" } },
      async ({ projectId, params, query, viewer }) => {
        const s = await ownSource(deps, projectId, params.id!);
        const syncs = (await store.listJobs(projectId)).filter((j) => j.kind === "sync-source" && j.payload["sourceId"] === s.id).sort(newestFirst);
        const p = page(syncs, paging(query, 20));
        const { id, name, kind, route: r, lastSyncAt, lastError } = s;
        return { source: { id, name, kind, route: r, lastSyncAt, lastError, partialFields: s.partialFields, scopeMode: s.root.scopeMode,
          ...(!viewer && s.lastRun ? { lastRun: s.lastRun } : {}) }, syncs: { ...p, items: p.items.map((j) => publicJob(j)) } };
      },
    ),
    route(
      "GET",
      "/api/v1/sources/:id/status",
      "read",
      { tag: "Sources", summary: "One source: what it holds by kind and modality, its media work and its open jobs" },
      async ({ projectId, params, viewer }) => {
        const s = await ownSource(deps, projectId, params.id!);
        const mine = (await store.listJobs(projectId)).filter((j) => j.payload["sourceId"] === s.id);
        const tally = (kind: string) => {
          const t: Record<string, number> = Object.fromEntries(STATES.map((st) => [st, 0]));
          for (const j of mine) if (j.kind === kind) t[j.state] = (t[j.state] ?? 0) + 1;
          return t;
        };
        const { id, name, kind, route: r, schedule, lastSyncAt, lastError, partialFields, createdAt } = s;
        const syncing = mine.find((j) => j.kind === "sync-source" && (j.state === "running" || j.state === "queued"));
        // Counts would include content a central-mode viewer may not read, so those callers get none (as GET /sources).
        const held = viewer ? {} : { counts: (await store.countBySource(projectId))[s.id] ?? { artifacts: 0, segments: 0 }, ...(await store.sourceBreakdown(projectId, s.id)) };
        return {
          source: { id, name, kind, route: r, schedule, createdAt, lastSyncAt, lastError, partialFields: partialFields ?? [], hasCredential: !!s.credentialId,
            ...(!viewer && (kind === "jira" || kind === "confluence") ? { lastRun: s.lastRun, lastInventoryAt: s.lastInventoryAt,
              hasCheckpoint: Boolean(s.encryptedBackfill), scopeMode: s.root.scopeMode } : {}) },
          ...held,
          syncs: tally("sync-source"),
          media: tally("media"),
          ...(syncing ? { syncing: publicJob(syncing) } : {}),
        };
      },
    ),
  ];
}
