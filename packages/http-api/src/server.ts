import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, join, resolve, sep } from "node:path";
import { pipeline as streamPipeline } from "node:stream/promises";
import { ConfigError, ForbiddenError, InputError, NotFoundError, type Viewer, type AccessRoute, type Credential, type KeyScope, type SourceKind } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { Ranker } from "@kg/ranking";
import type { Admin } from "@kg/admin";
import { handleMcpHttp, ingestStatus, knowledgeOverview, readArtifact, type ToolContext } from "@kg/mcp-server";
import { PRIORITY, type JobRunner } from "@kg/pipeline";
import { VisibilityCheck, changeTimeline, history, recordLink, reviewConvention, type ChangeBucketSize, type ChangeGrouping, type Channel, type Ledger, type Verifier } from "@kg/ledger";

export interface HttpApiDeps {
  store: KnowledgeStore;
  ranker: Ranker;
  admin: Admin;
  jobs: JobRunner;
  ledger?: Ledger;
  channel?: Channel;
  verifier?: Verifier;
  uploadsDir: string;
  /** Largest accepted upload in bytes (default 2 GiB). */
  maxUploadBytes?: number;
  audit?: ToolContext["audit"];
  version?: string;
  /** Re-mines conventions for a project; without it, POST /conventions/mine answers 501. */
  mineConventions?: (projectId: string) => Promise<unknown>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Handler = (c: { req: IncomingMessage; res: ServerResponse; projectId: string; keyName: string; viewer: Viewer | undefined; params: Record<string, string>; query: URLSearchParams; body: () => Promise<Record<string, unknown>> }) => Promise<unknown>;
interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  scope: KeyScope;
  handler: Handler;
}

function route(method: string, path: string, scope: KeyScope, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_m, k: string) => (keys.push(k), "([^/]+)"))}$`);
  return { method, pattern, keys, scope, handler };
}

async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "body must be a JSON object");
  }
}

const str = (v: unknown, name: string, required = true): string | undefined => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new HttpError(400, `${name} must be a string`);
  return v;
};

/**
 * The REST API and the MCP endpoint on one port. Every route is scoped to the project of the
 * caller's key; organization and project creation stay in the command line.
 */
export function createHttpApi(deps: HttpApiDeps): Server {
  const { store, ranker, admin, jobs } = deps;
  const own = async (projectId: string, sourceId: string) => {
    const s = await store.getSource(sourceId);
    if (!s || s.projectId !== projectId) throw new HttpError(404, `no source ${sourceId} in this project`);
    return s;
  };
  const publicSource = (s: Awaited<ReturnType<typeof own>>) => {
    const { cursor: _c, credentialId, ...rest } = s;
    return { ...rest, hasCredential: !!credentialId };
  };

  const routes: Route[] = [
    route("GET", "/api/v1/overview", "read", async ({ projectId, viewer }) => knowledgeOverview(store, projectId, deps.channel, viewer)),
    route("GET", "/api/v1/status", "read", async ({ projectId }) => ingestStatus(store, projectId)),
    // The viewer always comes from the key, never from the request body.
    route("POST", "/api/v1/ask", "read", async ({ projectId, body, viewer }) => {
      const b = await body();
      return ranker.ask(projectId, { ...(b as object), question: str(b.question, "question")!, viewer });
    }),
    route("POST", "/api/v1/search", "read", async ({ projectId, body, viewer }) => {
      const b = await body();
      return ranker.search(projectId, str(b.query, "query")!, { ...(b as object), viewer });
    }),
    route("POST", "/api/v1/context-for-code", "read", async ({ projectId, body, viewer }) => {
      const b = await body();
      if (!b.nodeId && !b.symbolKey && !b.path) throw new HttpError(400, "pass nodeId, symbolKey, or repo and path");
      return ranker.forCode(projectId, b as { nodeId?: string; symbolKey?: string; repo?: string; path?: string }, { ...(b as object), viewer });
    }),
    route("GET", "/api/v1/artifacts/:id", "read", async ({ projectId, params, query, viewer }) => {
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
    route("POST", "/api/v1/feedback", "write", async ({ body }) => {
      const b = await body();
      const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      await store.updateQueryFeedback(str(b.queryId, "queryId")!, arr(b.helpful), arr(b.unhelpful));
      return { ok: true };
    }),
    route("GET", "/api/v1/sources", "read", async ({ projectId }) => (await store.listSources(projectId)).map(publicSource)),
    route("POST", "/api/v1/sources", "admin", async ({ projectId, body }) => {
      const b = await body();
      const secret = b.secret as { kind?: string; value?: string } | undefined;
      const s = await admin.addSource({
        projectId,
        kind: str(b.kind, "kind") as SourceKind,
        name: str(b.name, "name")!,
        ...(b.route ? { route: str(b.route, "route") as AccessRoute } : {}),
        root: (b.root ?? {}) as Record<string, string>,
        ...(b.schedule ? { schedule: str(b.schedule, "schedule")! } : {}),
        ...(secret?.value ? { secret: { kind: secretKind(secret.kind), value: secret.value } } : {}),
      });
      return publicSource(s);
    }),
    route("PUT", "/api/v1/sources/:id/route", "admin", async ({ projectId, params, body }) => {
      await own(projectId, params.id!);
      const b = await body();
      const secret = b.secret as { kind?: string; value?: string } | undefined;
      return publicSource(await admin.switchRoute(params.id!, str(b.route, "route") as AccessRoute, secret?.value ? { kind: secretKind(secret.kind), value: secret.value } : undefined));
    }),
    route("DELETE", "/api/v1/sources/:id", "admin", async ({ projectId, params }) => {
      await own(projectId, params.id!);
      return admin.removeSource(params.id!);
    }),
    route("POST", "/api/v1/sources/:id/sync", "write", async ({ projectId, params, query }) => {
      const s = await own(projectId, params.id!);
      const job = await jobs.enqueueSync(s, PRIORITY.interactive, query.get("full") === "true");
      return job ? { queued: true, jobId: job.id } : { queued: false, reason: "a sync for this source is already queued or running" };
    }),
    route("POST", "/api/v1/sources/:id/upload", "write", async ({ req, projectId, params, query }) => {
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
      await store.upsertSource({ ...s, root: { ...s.root, path } });
      const job = await jobs.enqueueSync({ ...s, root: { ...s.root, path } }, PRIORITY.interactive);
      return { stored: name, bytes: size, jobId: job?.id };
    }),
    route("GET", "/api/v1/jobs", "read", async ({ projectId }) => store.listJobs(projectId)),
    ...ledgerRoutes(deps),
    ...verifyRoutes(deps),
  ];

  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/healthz") return send(res, 200, { ok: true, version: deps.version ?? "0.1.0" });
      if (url.pathname === "/mcp") return handleMcpHttp(req, res, { store, ranker, admin, ...(deps.ledger ? { ledger: deps.ledger } : {}), ...(deps.channel ? { channel: deps.channel } : {}), ...(deps.verifier ? { verifier: deps.verifier } : {}), ...(deps.audit ? { audit: deps.audit } : {}), ...(deps.version ? { version: deps.version } : {}) });
      const matches = routes.filter((r) => r.pattern.test(url.pathname));
      if (!matches.length) return send(res, 404, { error: "not found" });
      const r = matches.find((m) => m.method === req.method);
      if (!r) return send(res, 405, { error: "method not allowed" });
      const auth = await admin.authenticate((req.headers["authorization"] as string | undefined) ?? (req.headers["x-api-key"] as string | undefined), r.scope);
      const m = r.pattern.exec(url.pathname)!;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
      let parsed: Record<string, unknown> | undefined;
      const out = await r.handler({ req, res, projectId: auth.projectId, keyName: auth.key.name, viewer: auth.viewer, params, query: url.searchParams, body: async () => (parsed ??= await readJson(req)) });
      send(res, 200, out);
    })().catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : e instanceof ForbiddenError ? 401 : e instanceof NotFoundError ? 404 : e instanceof ConfigError || e instanceof InputError ? 400 : 500;
      if (!res.headersSent) send(res, status, { error: status === 500 ? "internal error" : (e as Error).message });
      if (status === 500) console.error(e);
    });
  });
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : typeof v === "string" && v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);

/**
 * Ledger, history and channel routes. Channel files are uploaded first and then named in a post;
 * a post can only attach files from this project's channel upload folder, never other local paths.
 */
function verifyRoutes(deps: HttpApiDeps): Route[] {
  const { verifier, store, ranker } = deps;
  if (!verifier) return [];
  const VERDICTS = ["supported", "contradicted", "insufficient"];
  return [
    // Run the checks for a segment or a claim.
    route("POST", "/api/v1/verify", "read", async ({ projectId, body, viewer }) => {
      const b = await body();
      const id = str(b.id, "id")!;
      let segmentId = id;
      if (id.startsWith("clm_")) {
        const c = (await store.listClaims(projectId)).find((x) => x.id === id);
        if (!c) throw new NotFoundError("claim", id);
        segmentId = c.segmentId;
      }
      if (!(await new VisibilityCheck(store, viewer).visibleSegments([segmentId])).has(segmentId)) throw new NotFoundError("segment", segmentId);
      const [r] = await verifier.verifySegments(projectId, [segmentId]);
      if (!r) throw new NotFoundError("segment", segmentId);
      return r;
    }),
    // Record a person's or an agent's verdict.
    route("POST", "/api/v1/verdicts", "write", async ({ projectId, keyName, body, viewer }) => {
      const b = await body();
      const target = String(b.id ?? "");
      const seg = target.startsWith("clm_") ? (await store.listClaims(projectId)).find((c) => c.id === target)?.segmentId : target;
      if (seg && !(await new VisibilityCheck(store, viewer).visibleSegments([seg])).has(seg)) throw new NotFoundError("segment or claim", target);
      const verdict = str(b.verdict, "verdict")!;
      if (!VERDICTS.includes(verdict)) throw new InputError(`verdict must be one of ${VERDICTS.join(", ")}`);
      const by = b.by === "human" ? "human" : "agent";
      const evidence = [keyName ? `${by}:${keyName}` : by, typeof b.evidence === "string" ? b.evidence : ""].filter(Boolean).join(": ");
      try {
        const v = await verifier.recordVerdict(projectId, str(b.id, "id")!, verdict as "supported", by, evidence);
        ranker.invalidate(projectId);
        return v;
      } catch {
        throw new NotFoundError("segment or claim", String(b.id));
      }
    }),
  ];
}

function ledgerRoutes(deps: HttpApiDeps): Route[] {
  const { ledger, channel, store, ranker } = deps;
  if (!ledger) return [];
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
    route("GET", "/api/v1/decisions", "read", async ({ projectId, query, viewer }) =>
      ledger.find(projectId, {
        viewer,
        ...(query.get("query") ? { query: query.get("query")! } : {}),
        ...(strs(query.get("scope")).length ? { scope: strs(query.get("scope")) } : {}),
        ...(strs(query.get("status")).length ? { status: strs(query.get("status")) as never } : {}),
        ...(query.get("asOf") ? { asOf: query.get("asOf")! } : {}),
        history: query.get("history") === "true",
        ...(query.get("limit") ? { limit: Math.min(50, Number(query.get("limit")) || 10) } : {}),
      }),
    ),
    route("POST", "/api/v1/decisions", "write", async ({ projectId, keyName, body }) => {
      const b = await body();
      const r = await ledger.record(projectId, {
        statement: str(b.statement, "statement")!, author: str(b.author, "author", false) ?? keyName, origin: "human",
        ...(b.rationale ? { rationale: str(b.rationale, "rationale")! } : {}), scope: strs(b.scope), evidence: strs(b.evidence),
        ...(b.decidedAt ? { decidedAt: str(b.decidedAt, "decidedAt")! } : {}), deciders: strs(b.deciders), alternatives: strs(b.alternatives),
      });
      ranker.invalidate(projectId);
      return r;
    }),
    route("GET", "/api/v1/decisions/pending-supersessions", "read", async ({ projectId }) => ledger.pendingSupersessions(projectId)),
    route("GET", "/api/v1/history", "read", async ({ projectId, query, viewer }) => {
      const t = Object.fromEntries(["nodeId", "symbolKey", "repo", "path", "name"].filter((k) => query.get(k)).map((k) => [k, query.get(k)!]));
      if (!t.nodeId && !t.symbolKey && !t.path && !t.name) throw new HttpError(400, "pass nodeId, symbolKey, repo and path, or name");
      return history(store, ranker, projectId, t, { ...(query.get("asOf") ? { asOf: query.get("asOf")! } : {}), ...(query.get("limit") ? { limit: Number(query.get("limit")) } : {}), viewer });
    }),
    route("GET", "/api/v1/changes", "read", async ({ projectId, query, viewer }) => {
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
    route("GET", "/api/v1/conventions", "read", async ({ projectId, query }) => store.listConventions(projectId, query.get("repo") ?? undefined)),
    route("POST", "/api/v1/conventions/mine", "write", async ({ projectId }) => {
      const r = await need(deps.mineConventions, "convention mining")(projectId);
      ranker.invalidate(projectId);
      return r;
    }),
    // Only a person confirms or rejects a convention, so this is REST and CLI only, never an MCP tool.
    route("POST", "/api/v1/conventions/:id/review", "write", async ({ projectId, keyName, params, body }) => {
      const b = await body();
      const verdict = str(b.verdict, "verdict")!;
      if (verdict !== "confirm" && verdict !== "reject") throw new HttpError(400, "verdict must be confirm or reject");
      return reviewConvention(store, projectId, params.id!, verdict, str(b.author, "author", false) ?? keyName, b.rule ? str(b.rule, "rule")! : undefined);
    }),
    route("POST", "/api/v1/links", "write", async ({ projectId, keyName, body }) => {
      const b = await body();
      const r = await recordLink(store, ranker, projectId, { from: str(b.from, "from")!, to: str(b.to, "to")!, author: str(b.author, "author", false) ?? keyName, ...(b.note ? { note: str(b.note, "note")! } : {}) });
      return r;
    }),
    route("POST", "/api/v1/channel/files", "write", async ({ req, projectId, query }) => {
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
    route("POST", "/api/v1/channel/posts", "write", async ({ projectId, keyName, body }) => {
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
    route("GET", "/api/v1/channel/questions", "read", async ({ projectId, query, viewer }) => need(channel, "the channel").questions(projectId, Number(query.get("limit")) || 20, viewer)),
    route("POST", "/api/v1/channel/questions/:id/answer", "write", async ({ projectId, keyName, params, body, viewer }) => {
      const b = await body();
      const r = await need(channel, "the channel").answer(projectId, params.id!, str(b.author, "author", false) ?? keyName, str(b.text, "text")!, viewer);
      ranker.invalidate(projectId);
      return r;
    }),
  ];
}

const SECRET_KINDS: Credential["kind"][] = ["github-pat", "atlassian-token", "atlassian-pat", "mcp-oauth", "code-graph-key", "other"];
function secretKind(k: string | undefined): Credential["kind"] {
  if (!k) return "other";
  if (!(SECRET_KINDS as string[]).includes(k)) throw new HttpError(400, `secret.kind must be one of ${SECRET_KINDS.join(", ")}`);
  return k as Credential["kind"];
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}
