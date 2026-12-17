import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { pipeline as streamPipeline } from "node:stream/promises";
import { ARTIFACT_KINDS, InputError, NotFoundError, canSee, type AccessRoute, type ArtifactKind, type CodeKind, type Credential, type Decision, type SourceKind } from "@kg/core";
import { ingestStatus, knowledgeOverview, readArtifact } from "@kg/mcp-server";
import { PRIORITY } from "@kg/pipeline";
import { VisibilityCheck, changeTimeline, history, recordLink, reviewConvention, type ChangeBucketSize, type ChangeGrouping } from "@kg/ledger";
import { codeMention, type RankFilters } from "@kg/ranking";
import { SourceHttpError, listBranches, listReachableRepos } from "@kg/connectors";
import { HttpError, page, paging, route, str, strs, type Route } from "./router.js";
import type { HttpApiDeps } from "./server.js";

/** Sources as callers see them: no sync cursor, no credential id. */
/** What /resolve takes: the kind a short id stands for, its store label and its id prefix. */
const RESOLVE_KINDS: Record<string, { label: "Source" | "Artifact" | "Segment" | "Job"; prefix: string }> = {
  source: { label: "Source", prefix: "src" },
  artifact: { label: "Artifact", prefix: "art" },
  segment: { label: "Segment", prefix: "seg" },
  job: { label: "Job", prefix: "job" },
};

export function publicSource<T extends { cursor?: unknown; credentialId?: string; encryptedBackfill?: string; processingFingerprint?: string; lastRun?: unknown; lastInventoryAt?: string }>(s: T) {
  const { cursor: _c, credentialId, encryptedBackfill: _checkpoint, processingFingerprint: _version, lastRun: _run, lastInventoryAt: _inventory, ...rest } = s;
  return { ...rest, hasCredential: !!credentialId };
}

export async function ownSource(deps: HttpApiDeps, projectId: string, sourceId: string) {
  const s = await deps.store.getSource(sourceId);
  if (!s || s.projectId !== projectId) throw new HttpError(404, `no source ${sourceId} in this project`);
  return s;
}

/** The filters ask and search take, documented once. */
const FILTER_DOC = {
  kinds: "string[], artifact kinds",
  sourceIds: "string[], source ids",
  repos: "string[], repositories",
  asOf: "string, ISO date: what was true then (valid time)",
  history: "boolean, keep superseded content",
};

const CODE_KINDS: CodeKind[] = ["class", "interface", "enum", "method", "endpoint", "config-key", "topic", "service", "file"];

/** Which code a request is about: a symbol key, a code-graph node id, or a repository and path. */
function codeTarget(get: (k: "nodeId" | "symbolKey" | "repo" | "path") => string | undefined): { nodeId?: string; symbolKey?: string; repo?: string; path?: string } {
  const t = Object.fromEntries((["nodeId", "symbolKey", "repo", "path"] as const).map((k) => [k, get(k)?.trim()]).filter(([, v]) => v)) as Record<string, string>;
  for (const v of Object.values(t)) if (v.length > 1000) throw new HttpError(400, "a code reference is at most 1000 characters");
  if (!t.nodeId && !t.symbolKey && !t.path) throw new HttpError(400, "pass a symbol key, a node id, or a repository and path");
  return t;
}

const budgetOf = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? { budgetTokens: Math.min(Math.floor(v), 32_000) } : {});

/** Only the documented filters reach the ranker; the viewer always comes from the key. */
function rankFilters(b: Record<string, unknown>): RankFilters {
  const kinds = strs(b.kinds);
  for (const k of kinds) if (!/^[a-z][a-z0-9-]{0,39}$/.test(k)) throw new HttpError(400, "kinds must be lowercase names such as page or issue");
  const asOf = str(b.asOf, "asOf", false);
  if (asOf !== undefined && Number.isNaN(Date.parse(asOf))) throw new HttpError(400, "asOf must be an ISO date");
  if (b.history !== undefined && typeof b.history !== "boolean") throw new HttpError(400, "history must be true or false");
  const sourceIds = strs(b.sourceIds);
  const repos = strs(b.repos);
  return {
    ...(kinds.length ? { kinds: kinds as ArtifactKind[] } : {}),
    ...(sourceIds.length ? { sourceIds } : {}),
    ...(repos.length ? { repos } : {}),
    ...(asOf ? { asOf: new Date(asOf).toISOString() } : {}),
    ...(b.history === true ? { history: true } : {}),
  };
}


const apiUrlOf = (b: Record<string, unknown>) => (typeof b.apiUrl === "string" && b.apiUrl.trim() ? { apiUrl: b.apiUrl.trim() } : {});

/** GitHub's answer, or a short error that keeps GitHub's status and drops anything that could hold the token. */
async function browse<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof SourceHttpError) {
      const status = e.status === 401 ? 400 : e.status === 403 || e.status === 404 ? e.status : 502;
      const why = e.status === 401 ? "GitHub did not accept the token" : e.status === 403 ? "GitHub refused: the token lacks access, or the rate limit was hit" : e.status === 404 ? "GitHub found no such repository for this token" : `GitHub answered ${e.status}`;
      let detail = "";
      try {
        const m = (JSON.parse(e.body) as { message?: unknown }).message;
        if (typeof m === "string") detail = `; GitHub says: ${m.slice(0, 200)}`;
      } catch {
        /* not JSON */
      }
      throw new HttpError(status, `${why}${detail}`);
    }
    if (e instanceof HttpError) throw e;
    throw new HttpError(e instanceof Error && /API address|plain names/.test(e.message) ? 400 : 502, e instanceof Error && /API address|plain names/.test(e.message) ? e.message : "GitHub could not be reached");
  }
}

/** Content, sources and uploads: every route is scoped to the caller's project. */
export function contentRoutes(deps: HttpApiDeps): Route[] {
  const { store, ranker, admin, jobs } = deps;
  const own = (projectId: string, sourceId: string) => ownSource(deps, projectId, sourceId);
  return [
    route("GET", "/api/v1/overview", "read", { tag: "Knowledge", summary: "What the project knows: sources, counts, recent decisions and open questions" }, async ({ projectId, viewer }) => knowledgeOverview(store, projectId, deps.channel, viewer)),
    route("GET", "/api/v1/status", "read", { tag: "Sources", summary: "Ingestion status per source" }, async ({ projectId, viewer }) => ingestStatus(store, projectId, viewer)),
    // The viewer always comes from the key, never from the request body.
    route("POST", "/api/v1/ask", "read", { tag: "Knowledge", summary: "Ranked, cited evidence for a question", body: { question: "*string", mode: "string, auto, local_only or live", pageId: "string, positive Confluence page id", anchors: "string[], code-graph node ids or symbol keys", ...FILTER_DOC, budgetTokens: "number" } }, async ({ projectId, body, viewer }) => {
      const b = await body();
      const mode = b.mode ?? "auto";
      if (mode !== "auto" && mode !== "local_only" && mode !== "live") throw new HttpError(400, "Invalid retrieval mode");
      const pageId = b.pageId;
      if (pageId !== undefined && (typeof pageId !== "string" || !/^[1-9]\d*$/.test(pageId))) throw new HttpError(400, "Expected a positive page id");
      const budget = typeof b.budgetTokens === "number" && Number.isFinite(b.budgetTokens) && b.budgetTokens > 0 ? { budgetTokens: Math.min(Math.floor(b.budgetTokens), 32_000) } : {};
      return ranker.ask(projectId, { ...rankFilters(b), mode, ...(pageId ? { pageId } : {}), ...budget, ...(strs(b.anchors).length ? { anchors: strs(b.anchors) } : {}), question: str(b.question, "question")!, viewer });
    }),
    route("POST", "/api/v1/search", "read", { tag: "Knowledge", summary: "Search segments, paged", body: { query: "*string", ...FILTER_DOC, limit: "number (default 10, max 50)", offset: "number" } }, async ({ projectId, body, viewer }) => {
      const b = await body();
      const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
      const limit = n(b.limit) === undefined ? undefined : Math.min(n(b.limit)!, 50);
      const offset = n(b.offset);
      return ranker.search(projectId, str(b.query, "query")!, { ...rankFilters(b), ...(limit ? { limit } : {}), ...(offset !== undefined ? { offset } : {}), viewer });
    }),
    route("POST", "/api/v1/context-for-code", "read", { tag: "Knowledge", summary: "Evidence about a code symbol", body: { nodeId: "string", symbolKey: "string", repo: "string", path: "string", ...FILTER_DOC, budgetTokens: "number" } }, async ({ projectId, body, viewer }) => {
      const b = await body();
      const t = codeTarget((k) => str(b[k], k, false));
      return ranker.forCode(projectId, t, { ...rankFilters(b), ...budgetOf(b.budgetTokens), viewer });
    }),
    route(
      "GET",
      "/api/v1/code",
      "read",
      {
        tag: "Knowledge",
        summary: "Everything known about a piece of code: the symbol, the code around it, and ranked, cited evidence",
        query: { key: "string, symbol key", nodeId: "string, code-graph node id", repo: "string", path: "string, file path in the repository", history: "boolean", budgetTokens: "number" },
      },
      async ({ projectId, query, viewer }) => {
        const t = codeTarget((k) => query.get(k === "symbolKey" ? "key" : k) || undefined);
        const hist = query.get("history");
        if (hist !== null && hist !== "true" && hist !== "false") throw new HttpError(400, "history must be true or false");
        const refs = (await ranker.resolveCode(projectId, t)).map(codeMention);
        const pack = await ranker.forCode(projectId, t, { ...(hist === "true" ? { history: true } : {}), ...budgetOf(query.get("budgetTokens") ? Number(query.get("budgetTokens")) : undefined), viewer });
        const { symbols: _keys, ...rest } = pack;
        return { ...rest, ...(refs[0] ? { target: refs[0] } : {}), related: refs.slice(1, 60), relatedTotal: Math.max(0, refs.length - 1) };
      },
    ),
    route(
      "GET",
      "/api/v1/code/symbols",
      "read",
      { tag: "Knowledge", summary: "Find code in the latest scan by name, paged", query: { q: "string, words the name holds", repo: "string", kind: "string, class, method, endpoint, ...", limit: "number (default 30, max 100)", offset: "number" } },
      async ({ projectId, query }) => {
        const kind = query.get("kind") || undefined;
        if (kind && !CODE_KINDS.includes(kind as CodeKind)) throw new HttpError(400, `kind must be one of ${CODE_KINDS.join(", ")}`);
        const words = (query.get("q") ?? "").toLowerCase().split(/[\s.#:]+/).filter(Boolean).slice(0, 8);
        const all = (await store.listCodeRefs(projectId)).filter((r) => r.exists);
        const repos = [...new Set(all.map((r) => r.repo))].sort();
        const repo = query.get("repo") || undefined;
        const first = words[0] ?? "";
        const found = all
          .filter((r) => (!repo || r.repo === repo) && (!kind || r.kind === kind))
          .map((r) => ({ r, m: codeMention(r) }))
          .filter(({ r, m }) => words.every((w) => m.name.toLowerCase().includes(w) || r.fqn.toLowerCase().includes(w) || (r.path ?? "").toLowerCase().includes(w)))
          .map(({ m }) => ({ m, rank: m.name.toLowerCase() === first ? 0 : m.name.toLowerCase().startsWith(first) ? 1 : 2 }))
          .sort((a, b) => a.rank - b.rank || a.m.name.localeCompare(b.m.name) || a.m.symbolKey.localeCompare(b.m.symbolKey))
          .map((x) => x.m);
        return { ...page(found, paging(query, 30, 100)), repos };
      },
    ),
    route(
      "GET",
      "/api/v1/artifacts",
      "read",
      { tag: "Knowledge", summary: "Artifacts the caller may read, newest first, paged; by source and kind", query: { source: "string, source id", kind: "string, comma separated artifact kinds (page, issue, ...)", q: "string, words the title holds", limit: "number (default 50, max 200)", offset: "number" } },
      async ({ projectId, query, viewer }) => {
        const kinds = strs(query.get("kind"));
        // A kind is a lowercase name; one no artifact has matches nothing (connectors and imports can add kinds).
        for (const k of kinds) if (!/^[a-z][a-z0-9-]{0,39}$/.test(k)) throw new HttpError(400, `kind must be a lowercase name such as ${ARTIFACT_KINDS.slice(0, 3).join(", ")}`);
        const source = query.get("source") ?? undefined;
        const words = (query.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        // Filtered by what the viewer may read before paging, so the total counts only those.
        const all = (await store.listArtifacts(projectId, { ...(source ? { sourceId: source } : {}), ...(kinds.length ? { kinds: kinds as ArtifactKind[] } : {}) }))
          .filter((a) => canSee(a, viewer) && words.every((w) => a.title.toLowerCase().includes(w)))
          .sort((a, b) => (b.updatedAt ?? b.recordedAt).localeCompare(a.updatedAt ?? a.recordedAt) || a.id.localeCompare(b.id));
        const p = page(all, paging(query));
        return {
          ...p,
          items: p.items.map(({ id, sourceId, kind, title, url, repo, version, status, authority, updatedAt, recordedAt, blob }) => ({ id, sourceId, kind, title, url, repo, version, status, authority, updatedAt: updatedAt ?? recordedAt, media: !!blob })),
        };
      },
    ),
    route("GET", "/api/v1/artifacts/:id", "read", { tag: "Knowledge", summary: "Read an artifact, by heading or offset", query: { heading: "string", offset: "number", maxTokens: "number", history: "boolean" } }, async ({ projectId, params, query, viewer }) => {
      const r = await readArtifact(store, projectId, {
        id: params.id!,
        ...(query.get("heading") ? { heading: query.get("heading")! } : {}),
        ...(query.get("offset") ? { offset: Number(query.get("offset")) } : {}),
        ...(query.get("maxTokens") ? { maxTokens: Number(query.get("maxTokens")) } : {}),
        includeHistory: query.get("history") === "true",
      }, viewer);
      if (!r) throw new HttpError(404, `no artifact ${params.id}`);
      return r;
    }),
    route("POST", "/api/v1/feedback", "write", { tag: "Knowledge", summary: "Mark results of a logged query helpful or unhelpful", body: { queryId: "*string", helpful: "string[], segment ids", unhelpful: "string[], segment ids" } }, async ({ projectId, body }) => {
      const b = await body();
      const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      const queryId = str(b.queryId, "queryId")!;
      // A key marks only its own project's queries (as the MCP feedback tool does).
      if (!(await store.listQueryLogs(projectId, 500)).some((l) => l.id === queryId)) throw new HttpError(404, `no recent query ${queryId} in this project`);
      await store.updateQueryFeedback(queryId, arr(b.helpful), arr(b.unhelpful));
      return { ok: true };
    }),
    route("GET", "/api/v1/sources", "read", { tag: "Sources", summary: "List sources (no cursor, no credential id), with what each holds when the caller may see every count" }, async ({ projectId, viewer }) => {
      const sources = (await store.listSources(projectId)).map(publicSource);
      // Counts would include content a central-mode viewer may not read, so those callers get none.
      if (viewer) return sources;
      const counts = await store.countBySource(projectId);
      return sources.map((s) => ({ ...s, counts: counts[s.id] ?? { artifacts: 0, segments: 0 } }));
    }),
    route("POST", "/api/v1/sources", "admin", { tag: "Sources", summary: "Add a source; a secret is stored encrypted and never returned", body: { kind: "*string, git|github|confluence|jira|folder|upload|channel", name: "*string", route: "string, rest-token|mcp-oauth|export-upload|local", root: "object, string values", schedule: "string", secret: "object {kind, value}" } }, async ({ projectId, body, operator }) => {
      const b = await body();
      const secret = b.secret as { kind?: string; value?: string } | undefined;
      const kind = str(b.kind, "kind") as SourceKind;
      const root = rootOf(b.root);
      // Only the owner, on a server that is theirs, may point a source at this machine's disk (D-057, D-094).
      const local = localReference(kind, root);
      if (local && !(operator && !deps.operator?.central)) throw new HttpError(403, `${local} names this server's own disk; only the operator of a local server may add such a source (use an upload, or a remote URL)`);
      const s = await admin.addSource({
        projectId,
        kind,
        name: str(b.name, "name")!,
        ...(b.route ? { route: str(b.route, "route") as AccessRoute } : {}),
        root,
        ...(b.schedule ? { schedule: str(b.schedule, "schedule")! } : {}),
        ...(secret?.value ? { secret: { kind: secretKind(secret.kind), value: secret.value } } : {}),
      });
      return publicSource(s);
    }),
    // The token typed into the add-source form lists what it can reach; it is used for these calls only,
    // never stored or echoed, and a refusal from GitHub comes back without it.
    route("POST", "/api/v1/sources/github/repos", "admin", { tag: "Sources", summary: "Repositories a GitHub token can read, for choosing them when a source is added (the token is not stored)", body: { token: "*string", apiUrl: "string, GitHub Enterprise Server API address" } }, async ({ body }) => {
      const b = await body();
      return browse(() => listReachableRepos({ token: str(b.token, "token")!, ...apiUrlOf(b), fetch: deps.githubFetch ?? fetch }));
    }),
    route("POST", "/api/v1/sources/github/branches", "admin", { tag: "Sources", summary: "A repository's branches, default first, for choosing one when a source is added (the token is not stored)", body: { token: "*string", owner: "*string", repo: "*string", apiUrl: "string" } }, async ({ body }) => {
      const b = await body();
      return browse(() => listBranches({ token: str(b.token, "token")!, owner: str(b.owner, "owner")!, repo: str(b.repo, "repo")!, ...apiUrlOf(b), fetch: deps.githubFetch ?? fetch }));
    }),
    route("PUT", "/api/v1/sources/:id/route", "admin", { tag: "Sources", summary: "Switch a source to another access route, or give it a new token; what it ingested stays", body: { route: "*string", secret: "object {kind, value}", root: "object, string values to add or change for the new route" } }, async ({ projectId, params, body, operator }) => {
      const s = await own(projectId, params.id!);
      const b = await body();
      const secret = b.secret as { kind?: string; value?: string } | undefined;
      const patch = rootOf(b.root);
      const local = localReference(s.kind, patch);
      if (local && !(operator && !deps.operator?.central)) throw new HttpError(403, `${local} names this server's own disk; only the operator of a local server may set it`);
      return publicSource(await admin.switchRoute(params.id!, str(b.route, "route") as AccessRoute, secret?.value ? { kind: secretKind(secret.kind), value: secret.value } : undefined, patch));
    }),
    route("PATCH", "/api/v1/sources/:id", "admin", { tag: "Sources", summary: "Edit a source's name, schedule and root fields; the token and what it ingested stay", body: { name: "string", schedule: "string", root: "object, string values to set or change", clear: "array of root field names to remove" } }, async ({ projectId, params, body, operator }) => {
      const s = await own(projectId, params.id!);
      const b = await body();
      const patch = rootOf(b.root);
      const clear = b.clear === undefined ? [] : b.clear;
      if (!Array.isArray(clear) || clear.some((k) => typeof k !== "string")) throw new HttpError(400, "clear must be a list of field names");
      const local = localReference(s.kind, patch);
      if (local && !(operator && !deps.operator?.central)) throw new HttpError(403, `${local} names this server's own disk; only the operator of a local server may set it`);
      return publicSource(await admin.updateSource(params.id!, {
        ...(b.name !== undefined ? { name: str(b.name, "name")! } : {}),
        ...(b.schedule !== undefined ? { schedule: str(b.schedule, "schedule")! } : {}),
        root: patch,
        clear: clear as string[],
      }));
    }),
    route("DELETE", "/api/v1/sources/:id", "admin", { tag: "Sources", summary: "Remove a source and everything ingested from it" }, async ({ projectId, params }) => {
      await own(projectId, params.id!);
      return admin.removeSource(params.id!);
    }),
    route("POST", "/api/v1/sources/:id/sync", "write", { tag: "Sources", summary: "Queue a sync", query: { full: "boolean" } }, async ({ projectId, params, query }) => {
      const s = await own(projectId, params.id!);
      const job = await jobs.enqueueSync(s, PRIORITY.interactive, query.get("full") === "true");
      return job ? { queued: true, jobId: job.id } : { queued: false, reason: "a sync for this source is already queued or running" };
    }),
    route("POST", "/api/v1/sources/:id/upload", "write", { tag: "Sources", summary: "Upload an export for a source on the export-upload route", query: { filename: "string" }, upload: "the export file" }, async ({ req, projectId, params, query }) => {
      const s = await own(projectId, params.id!);
      if (s.route !== "export-upload") throw new HttpError(400, "uploads go to sources on the export-upload route");
      const name = basename(query.get("filename") ?? (req.headers["x-filename"] as string | undefined) ?? "export.zip").replace(/[^\w.-]/g, "_");
      const dir = join(deps.uploadsDir, s.id);
      await mkdir(dir, { recursive: true });
      const path = join(dir, name);
      const max = deps.maxUploadBytes ?? 2 * 1024 ** 3;
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) req.destroy(new HttpError(413, "upload too large"));
      });
      await streamPipeline(req, createWriteStream(path));
      // A Confluence or Jira export is read as one file. Plain documents collect in the source's
      // upload folder, which is read as a folder, so each upload adds to what came before.
      const read = s.kind === "upload" && !s.root.product ? dir : path;
      await store.upsertSource({ ...s, root: { ...s.root, path: read } });
      const job = await jobs.enqueueSync({ ...s, root: { ...s.root, path: read } }, PRIORITY.interactive);
      return { stored: name, bytes: size, jobId: job?.id };
    }),
  ];
}

export function verifyRoutes(deps: HttpApiDeps): Route[] {
  const { store, ranker } = deps;
  // Declared on every server, so the OpenAPI document lists them; without a verifier they answer 501.
  const need = () => {
    if (!deps.verifier) throw new HttpError(501, "verification is not available on this server");
    return deps.verifier;
  };
  const VERDICTS = ["supported", "contradicted", "insufficient"];
  const STATES = ["drifted", "verified", "unverifiable"] as const;
  return [
    // A short id in a link (the first characters after the prefix) back to the full id. Something the
    // viewer cannot read answers exactly like something that is not there.
    route("GET", "/api/v1/resolve", "read", { tag: "Knowledge", summary: "The full id a short id in a link stands for", query: { kind: "*string, source|artifact|segment|job", id: "*string, the short id (6 to 32 hex characters) or a full id" } }, async ({ projectId, query, viewer }) => {
      const kind = RESOLVE_KINDS[query.get("kind") ?? ""];
      if (!kind) throw new InputError(`kind must be one of ${Object.keys(RESOLVE_KINDS).join(", ")}`);
      const raw = (query.get("id") ?? "").trim().toLowerCase();
      const hex = raw.startsWith(`${kind.prefix}_`) ? raw.slice(kind.prefix.length + 1) : raw;
      if (!/^[0-9a-f]{6,32}$/.test(hex)) throw new InputError("id must be 6 to 32 hex characters, or a full id");
      const found = await store.findIdsByPrefix(projectId, kind.label, `${kind.prefix}_${hex}`, 10);
      const vis = new VisibilityCheck(store, viewer);
      const seen = kind.label === "Segment" ? await vis.visibleSegments(found) : undefined;
      const mine = [];
      for (const id of found) if (kind.label === "Artifact" ? await vis.artifactVisible(id) : seen ? seen.has(id) : true) mine.push(id);
      if (mine.length === 0) throw new NotFoundError(query.get("kind")!, raw);
      if (mine.length > 1) throw new HttpError(409, `more than one ${query.get("kind")} starts with ${raw}; use more of the id`);
      return { id: mine[0]! };
    }),
    // What was checked and how it came out, a state at a time. A plain read of the store, so it answers
    // on a server without a verifier too (everything shows as never checked there).
    route("GET", "/api/v1/verification", "read", { tag: "Verification", summary: "Checked passages by state, with their claims and the commit each was checked at", query: { state: "string, drifted|verified|unverifiable (default drifted)", limit: "integer, at most 100 (default 30)", offset: "integer", segment: "string, one passage by its full id, whatever its state" } }, async ({ projectId, query, viewer }) => {
      const state = (query.get("state") ?? "drifted") as (typeof STATES)[number];
      if (!STATES.includes(state)) throw new InputError(`state must be one of ${STATES.join(", ")}`);
      const p = paging(query, 30, 100);
      const checked = await store.listSegments(projectId, { verification: [...STATES] });
      const seen = await new VisibilityCheck(store, viewer).visibleSegments(checked.map((x) => x.id));
      const visible = checked.filter((x) => seen.has(x.id));
      const counts = Object.fromEntries(STATES.map((st) => [st, visible.filter((x) => x.verification === st).length])) as Record<(typeof STATES)[number], number>;
      // Newest first: a stale page is often the newer one, so its date gives nothing away.
      const only = query.get("segment");
      const one = page(visible.filter((x) => (only ? x.id === only : x.verification === state)).sort((a, b) => b.validFrom.localeCompare(a.validFrom) || a.id.localeCompare(b.id)), p);
      const claims = await store.listClaims(projectId, one.items.map((x) => x.id));
      const titles = new Map<string, string>();
      for (const id of new Set(one.items.map((x) => x.artifactId))) titles.set(id, (await store.getArtifact(id))?.title ?? "");
      // The code a claim is about, and whether it is still in the latest scan, so the page can link to it.
      const mentionOf = async (key: string) => {
        const ref = await store.getCodeRef(projectId, key);
        if (ref) return codeMention(ref);
        const [repo = "", kind = "", fqn = "", member] = key.split("::");
        const cls = fqn.split(".").pop() ?? fqn;
        return { symbolKey: key, name: member ? `${cls}.${member.replace(/\(.*$/, "")}` : cls, kind, repo, exists: false };
      };
      const items = [];
      for (const sg of one.items) {
        const verdict = await store.latestVerification(sg.id);
        const mine = [];
        for (const c of claims.filter((x) => x.segmentId === sg.id)) {
          const v = await store.latestVerification(c.id);
          const code = [];
          for (const key of [c.subject, c.object]) if (key?.includes("::")) code.push(await mentionOf(key));
          mine.push({ id: c.id, subject: c.subject, predicate: c.predicate, ...(c.object ? { object: c.object } : {}), text: c.text, ...(code.length ? { code } : {}), ...(v ? { verdict: v.verdict, method: v.method, at: v.at, ...(v.commit ? { commit: v.commit } : {}), ...(v.evidence ? { evidence: v.evidence } : {}) } : {}) });
        }
        // Contradicted claims first, then the ones nothing could check.
        const order = { contradicted: 0, insufficient: 1, supported: 2 } as Record<string, number>;
        mine.sort((a, b) => (order[a.verdict ?? "insufficient"] ?? 1) - (order[b.verdict ?? "insufficient"] ?? 1));
        items.push({
          segmentId: sg.id, artifactId: sg.artifactId, title: titles.get(sg.artifactId) ?? "", kind: sg.kind, ...(sg.repo ? { repo: sg.repo } : {}),
          headingPath: sg.locator.headingPath ?? [], text: sg.text.length > 600 ? `${sg.text.slice(0, 597)}…` : sg.text, writtenAt: sg.validFrom,
          state: sg.verification, ...(sg.verifiedAt ? { commit: sg.verifiedAt } : {}),
          ...(verdict ? { verdict: { verdict: verdict.verdict, method: verdict.method, at: verdict.at, ...(verdict.commit ? { commit: verdict.commit } : {}), ...(verdict.evidence ? { evidence: verdict.evidence } : {}) } } : {}),
          claims: mine,
        });
      }
      return { ...one, items, counts, state };
    }),
    // Run the checks for a segment or a claim.
    route("POST", "/api/v1/verify", "read", { tag: "Verification", summary: "Check a segment or claim against the code", body: { id: "*string, seg_... or clm_..." } }, async ({ projectId, body, viewer }) => {
      const b = await body();
      const id = str(b.id, "id")!;
      let segmentId = id;
      if (id.startsWith("clm_")) {
        const c = (await store.listClaims(projectId)).find((x) => x.id === id);
        if (!c) throw new NotFoundError("claim", id);
        segmentId = c.segmentId;
      }
      if (!(await new VisibilityCheck(store, viewer).visibleSegments([segmentId])).has(segmentId)) throw new NotFoundError("segment", segmentId);
      const [r] = await need().verifySegments(projectId, [segmentId]);
      if (!r) throw new NotFoundError("segment", segmentId);
      return r;
    }),
    // Record a person's or an agent's verdict.
    route("POST", "/api/v1/verdicts", "write", { tag: "Verification", summary: "Record a verdict on a segment or claim", body: { id: "*string", verdict: "*string, supported|contradicted|insufficient", by: "string, human|agent", evidence: "string" } }, async ({ projectId, keyName, body, viewer }) => {
      const b = await body();
      const target = String(b.id ?? "");
      const seg = target.startsWith("clm_") ? (await store.listClaims(projectId)).find((c) => c.id === target)?.segmentId : target;
      if (seg && !(await new VisibilityCheck(store, viewer).visibleSegments([seg])).has(seg)) throw new NotFoundError("segment or claim", target);
      const verdict = str(b.verdict, "verdict")!;
      if (!VERDICTS.includes(verdict)) throw new InputError(`verdict must be one of ${VERDICTS.join(", ")}`);
      const by = b.by === "human" ? "human" : "agent";
      const evidence = [keyName ? `${by}:${keyName}` : by, typeof b.evidence === "string" ? b.evidence : ""].filter(Boolean).join(": ");
      try {
        const v = await need().recordVerdict(projectId, str(b.id, "id")!, verdict as "supported", by, evidence);
        ranker.invalidate(projectId);
        return v;
      } catch {
        throw new NotFoundError("segment or claim", String(b.id));
      }
    }),
  ];
}

export function ledgerRoutes(deps: HttpApiDeps): Route[] {
  const { channel, store, ranker } = deps;
  // Declared on every server, so the OpenAPI document lists them; what a server lacks answers 501.
  const need = <T>(v: T | undefined, what: string): T => {
    if (!v) throw new HttpError(501, `${what} is not available on this server`);
    return v;
  };
  const channelDir = (projectId: string) => join(deps.uploadsDir, "channel", projectId);
  const channelFile = (projectId: string, name: string) => {
    const dir = resolve(channelDir(projectId));
    const p = resolve(dir, basename(name));
    if (!p.startsWith(dir + sep)) throw new HttpError(400, `bad file name ${name}`);
    return p;
  };
  return [
    route("GET", "/api/v1/decisions", "read", { tag: "Decisions", summary: "Decision timeline for a question or scope", query: { query: "string", scope: "string, comma separated", asOf: "string", limit: "number" } }, async ({ projectId, query, viewer }) => {
      if (!query.get("query") && !strs(query.get("scope")).length) throw new HttpError(400, "pass query or scope");
      return need(deps.ledger, "the decision ledger").timeline(ranker, projectId, {
        viewer,
        ...(query.get("query") ? { query: query.get("query")! } : {}),
        ...(strs(query.get("scope")).length ? { scope: strs(query.get("scope")) } : {}),
        ...(query.get("asOf") ? { asOf: query.get("asOf")! } : {}),
        ...(query.get("limit") ? { limit: Math.min(50, Number(query.get("limit")) || 20) } : {}),
      });
    }),
    // Every recorded decision the caller may read, newest first: what the decisions page opens on before
    // anything is asked, and the names its scope filter offers.
    route("GET", "/api/v1/decisions/recorded", "read", { tag: "Decisions", summary: "Recorded decisions, newest first, with the scopes they cover", query: { scope: "string, comma separated", asOf: "string", limit: "number" } }, async ({ projectId, query, viewer }) => {
      const rawAsOf = query.get("asOf") ?? undefined;
      if (rawAsOf && Number.isNaN(Date.parse(rawAsOf))) throw new HttpError(400, "asOf is not a date");
      // Compared as instants, so a bare day and a full timestamp both work.
      const asOf = rawAsOf ? new Date(rawAsOf).toISOString() : undefined;
      const want = new Set(strs(query.get("scope")).map((x) => x.toLowerCase()));
      const limit = Math.min(200, Math.max(1, Number(query.get("limit")) || 100));
      const vis = new VisibilityCheck(store, viewer);
      const seen: Decision[] = [];
      for (const raw of await store.listDecisions(projectId, {})) {
        if (asOf && raw.decidedAt > asOf) continue;
        const d = await vis.decision(raw);
        if (d) seen.push(d);
      }
      const scopes = new Map<string, number>();
      for (const d of seen) for (const x of d.scope) scopes.set(x, (scopes.get(x) ?? 0) + 1);
      const picked = seen.filter((d) => !want.size || d.scope.some((x) => want.has(x.toLowerCase()))).sort((a, b) => b.decidedAt.localeCompare(a.decidedAt) || a.id.localeCompare(b.id));
      const shown = picked.slice(0, limit);
      const links = await store.linksFrom(shown.map((d) => d.id), ["SUPERSEDES"]);
      const supersedes = (id: string) => links.filter((l) => l.from === id && !l.rejected && l.props?.["state"] === "applied").map((l) => l.to);
      // Decisions taken after asOf were left out above, so one they replaced still held on that date.
      const inWindow = new Set(seen.map((d) => d.id));
      return {
        items: shown.map((d) => {
          const was = supersedes(d.id).filter((x) => inWindow.has(x) || !asOf);
          const { supersededBy, ...rest } = d;
          const replaced = supersededBy && inWindow.has(supersededBy) ? supersededBy : undefined;
          const status = d.status === "superseded" && !replaced ? "accepted" : d.status;
          return { ...rest, status, ...(replaced ? { supersededBy: replaced } : {}), ...(was.length ? { supersedes: was } : {}) };
        }),
        total: picked.length,
        scopes: [...scopes].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      };
    }),
    route("POST", "/api/v1/decisions", "write", { tag: "Decisions", summary: "Record a decision", body: { statement: "*string", rationale: "string", scope: "string[]", evidence: "string[]", decidedAt: "string", deciders: "string[]", alternatives: "string[]", supersedes: "string[]", author: "string" } }, async ({ projectId, keyName, body }) => {
      const b = await body();
      const r = await need(deps.ledger, "the decision ledger").record(projectId, {
        statement: str(b.statement, "statement")!, author: str(b.author, "author", false) ?? keyName, origin: "human",
        ...(b.rationale ? { rationale: str(b.rationale, "rationale")! } : {}), scope: strs(b.scope), evidence: strs(b.evidence),
        ...(b.decidedAt ? { decidedAt: str(b.decidedAt, "decidedAt")! } : {}), deciders: strs(b.deciders), alternatives: strs(b.alternatives), supersedes: strs(b.supersedes),
      });
      ranker.invalidate(projectId);
      return r;
    }),
    route("GET", "/api/v1/history", "read", { tag: "Decisions", summary: "History of a code symbol, file or name", query: { nodeId: "string", symbolKey: "string", repo: "string", path: "string", name: "string", asOf: "string", limit: "number" } }, async ({ projectId, query, viewer }) => {
      const t = Object.fromEntries(["nodeId", "symbolKey", "repo", "path", "name"].filter((k) => query.get(k)).map((k) => [k, query.get(k)!]));
      if (!t.nodeId && !t.symbolKey && !t.path && !t.name) throw new HttpError(400, "pass nodeId, symbolKey, repo and path, or name");
      return history(store, ranker, projectId, t, { ...(query.get("asOf") ? { asOf: query.get("asOf")! } : {}), ...(query.get("limit") ? { limit: Number(query.get("limit")) } : {}), viewer });
    }),
    route("GET", "/api/v1/changes", "read", { tag: "Decisions", summary: "Change timeline (counts only)", query: { by: "string, repo|epic|component", bucket: "string, week|month", from: "string", to: "string", only: "string", limit: "number" } }, async ({ projectId, query, viewer }) => {
      const by = query.get("by") ?? "repo";
      const bucket = query.get("bucket") ?? "week";
      if (!["repo", "epic", "component"].includes(by)) throw new HttpError(400, "by must be repo, epic or component");
      if (!["week", "month"].includes(bucket)) throw new HttpError(400, "bucket must be week or month");
      for (const k of ["from", "to"]) if (query.get(k) && Number.isNaN(Date.parse(query.get(k)!))) throw new HttpError(400, `${k} is not a date`);
      return changeTimeline(store, projectId, {
        viewer,
        by: by as ChangeGrouping, bucket: bucket as ChangeBucketSize,
        ...(query.get("from") ? { from: query.get("from")! } : {}), ...(query.get("to") ? { to: query.get("to")! } : {}),
        ...(strs(query.get("only")).length ? { only: strs(query.get("only")) } : {}), ...(query.get("limit") ? { limit: Math.min(50, Number(query.get("limit")) || 12) } : {}),
      });
    }),
    route("GET", "/api/v1/conventions", "read", { tag: "Conventions", summary: "List mined conventions", query: { repo: "string" } }, async ({ projectId, query }) => store.listConventions(projectId, query.get("repo") ?? undefined)),
    route("POST", "/api/v1/conventions/mine", "write", { tag: "Conventions", summary: "Mine conventions again" }, async ({ projectId }) => {
      const r = await need(deps.mineConventions, "convention mining")(projectId);
      ranker.invalidate(projectId);
      return r;
    }),
    // Only a person confirms or rejects a convention, so this is REST and CLI only, never an MCP tool.
    route("POST", "/api/v1/conventions/:id/review", "write", { tag: "Conventions", summary: "Confirm, reject or reopen a convention (people only)", body: { verdict: "*string, confirm|reject|reopen", rule: "string, new wording when confirming", author: "string" } }, async ({ projectId, keyName, params, body }) => {
      const b = await body();
      const verdict = str(b.verdict, "verdict")!;
      if (verdict !== "confirm" && verdict !== "reject" && verdict !== "reopen") throw new HttpError(400, "verdict must be confirm, reject or reopen");
      return reviewConvention(store, projectId, params.id!, verdict, str(b.author, "author", false) ?? keyName, b.rule ? str(b.rule, "rule")! : undefined);
    }),
    route("POST", "/api/v1/links", "write", { tag: "Decisions", summary: "Record a link a person made", body: { from: "*string", to: "*string", note: "string", author: "string" } }, async ({ projectId, keyName, body }) => {
      const b = await body();
      const r = await recordLink(store, ranker, projectId, { from: str(b.from, "from")!, to: str(b.to, "to")!, author: str(b.author, "author", false) ?? keyName, ...(b.note ? { note: str(b.note, "note")! } : {}) });
      return r;
    }),
    route("POST", "/api/v1/channel/files", "write", { tag: "Channel", summary: "Upload a file for a channel post", query: { filename: "string" }, upload: "the file" }, async ({ req, projectId, query }) => {
      const name = basename(query.get("filename") ?? (req.headers["x-filename"] as string | undefined) ?? "file").replace(/[^\w.-]/g, "_");
      await mkdir(channelDir(projectId), { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
      const stored = `${stamp}-${name}`;
      const max = deps.maxUploadBytes ?? 2 * 1024 ** 3;
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > max) req.destroy(new HttpError(413, "upload too large"));
      });
      await streamPipeline(req, createWriteStream(channelFile(projectId, stored)));
      return { file: stored, bytes: size };
    }),
    route("POST", "/api/v1/channel/posts", "write", { tag: "Channel", summary: "Post to the interview channel", body: { text: "string", links: "string[]", files: "string[], names from the upload route", audio: "string, a name from the upload route", decision: "boolean", scope: "string[]", author: "string" } }, async ({ projectId, keyName, body }) => {
      const b = await body();
      const ch = need(channel, "the channel");
      const r = await ch.post(projectId, {
        author: str(b.author, "author", false) ?? keyName,
        ...(b.text ? { text: str(b.text, "text")! } : {}),
        links: strs(b.links),
        attachments: strs(b.files).map((f) => channelFile(projectId, f)),
        ...(b.audio ? { audio: channelFile(projectId, str(b.audio, "audio")!) } : {}),
        decision: b.decision === true,
        scope: strs(b.scope),
      });
      ranker.invalidate(projectId);
      return r;
    }),
    route("GET", "/api/v1/channel/posts", "read", { tag: "Channel", summary: "The channel's entries, newest first, with transcripts, attachments, links, recorded decisions and answered questions", query: { limit: "number", before: "string, an instant: entries posted before it" } }, async ({ projectId, query, viewer }) => {
      const before = query.get("before") ?? undefined;
      if (before && Number.isNaN(Date.parse(before))) throw new HttpError(400, "before is not a date");
      return need(channel, "the channel").entries(projectId, {
        limit: Number(query.get("limit")) || 30,
        ...(before ? { before: new Date(before).toISOString() } : {}),
        ...(viewer ? { viewer } : {}),
      });
    }),
    route("GET", "/api/v1/channel/questions", "read", { tag: "Channel", summary: "Open questions for people", query: { limit: "number" } }, async ({ projectId, query, viewer }) => need(channel, "the channel").questions(projectId, Number(query.get("limit")) || 20, viewer)),
    route("POST", "/api/v1/channel/questions/:id/answer", "write", { tag: "Channel", summary: "Answer an open question", body: { text: "*string", author: "string" } }, async ({ projectId, keyName, params, body, viewer }) => {
      const b = await body();
      const r = await need(channel, "the channel").answer(projectId, params.id!, str(b.author, "author", false) ?? keyName, str(b.text, "text")!, viewer);
      ranker.invalidate(projectId);
      return r;
    }),
  ];
}

/** A source root from a request: a flat object of strings, nothing else. */
function rootOf(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "root must be an object of strings");
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (typeof x !== "string") throw new HttpError(400, `root.${k} must be a string`);
    const t = x.trim();
    if (t) out[k] = t;
  }
  return out;
}

const REMOTE_GIT = /^(?:(?:https?|ssh|git):\/\/\S+|[\w.][\w.-]*@[\w.-]+:[^\s-]\S*)$/i;

/**
 * The root key that would make the server read its own disk, if any: a `path`, or a git URL that is
 * not a remote (a local directory, file://, or a git transport that runs a command).
 */
export function localReference(kind: SourceKind, root: Record<string, string>): string | undefined {
  if (root.path) return "root.path";
  if (kind === "git" && root.url && !REMOTE_GIT.test(root.url)) return "root.url";
  return undefined;
}

const SECRET_KINDS: Credential["kind"][] = ["github-pat", "atlassian-token", "atlassian-pat", "mcp-oauth", "code-graph-key", "other"];
function secretKind(k: string | undefined): Credential["kind"] {
  if (!k) return "other";
  if (!(SECRET_KINDS as string[]).includes(k)) throw new HttpError(400, `secret.kind must be one of ${SECRET_KINDS.join(", ")}`);
  return k as Credential["kind"];
}
