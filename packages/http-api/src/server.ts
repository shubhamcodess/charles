import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { pipeline as streamPipeline } from "node:stream/promises";
import { ConfigError, ForbiddenError, NotFoundError, type AccessRoute, type Credential, type KeyScope, type SourceKind } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { Ranker } from "@kg/ranking";
import type { Admin } from "@kg/admin";
import { handleMcpHttp, ingestStatus, knowledgeOverview, readArtifact, type ToolContext } from "@kg/mcp-server";
import { PRIORITY, type JobRunner } from "@kg/pipeline";

export interface HttpApiDeps {
  store: KnowledgeStore;
  ranker: Ranker;
  admin: Admin;
  jobs: JobRunner;
  uploadsDir: string;
  /** Largest accepted upload in bytes (default 2 GiB). */
  maxUploadBytes?: number;
  audit?: ToolContext["audit"];
  version?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Handler = (c: { req: IncomingMessage; res: ServerResponse; projectId: string; params: Record<string, string>; query: URLSearchParams; body: () => Promise<Record<string, unknown>> }) => Promise<unknown>;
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
    route("GET", "/api/v1/overview", "read", async ({ projectId }) => knowledgeOverview(store, projectId)),
    route("GET", "/api/v1/status", "read", async ({ projectId }) => ingestStatus(store, projectId)),
    route("POST", "/api/v1/ask", "read", async ({ projectId, body }) => {
      const b = await body();
      return ranker.ask(projectId, { ...(b as object), question: str(b.question, "question")! });
    }),
    route("POST", "/api/v1/search", "read", async ({ projectId, body }) => {
      const b = await body();
      return ranker.search(projectId, str(b.query, "query")!, b as object);
    }),
    route("POST", "/api/v1/context-for-code", "read", async ({ projectId, body }) => {
      const b = await body();
      if (!b.nodeId && !b.symbolKey && !b.path) throw new HttpError(400, "pass nodeId, symbolKey, or repo and path");
      return ranker.forCode(projectId, b as { nodeId?: string; symbolKey?: string; repo?: string; path?: string }, b as object);
    }),
    route("GET", "/api/v1/artifacts/:id", "read", async ({ projectId, params, query }) => {
      const r = await readArtifact(store, projectId, {
        id: params.id!,
        ...(query.get("heading") ? { heading: query.get("heading")! } : {}),
        ...(query.get("offset") ? { offset: Number(query.get("offset")) } : {}),
        ...(query.get("maxTokens") ? { maxTokens: Number(query.get("maxTokens")) } : {}),
        includeHistory: query.get("history") === "true",
      });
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
  ];

  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/healthz") return send(res, 200, { ok: true, version: deps.version ?? "0.1.0" });
      if (url.pathname === "/mcp") return handleMcpHttp(req, res, { store, ranker, admin, ...(deps.audit ? { audit: deps.audit } : {}), ...(deps.version ? { version: deps.version } : {}) });
      const matches = routes.filter((r) => r.pattern.test(url.pathname));
      if (!matches.length) return send(res, 404, { error: "not found" });
      const r = matches.find((m) => m.method === req.method);
      if (!r) return send(res, 405, { error: "method not allowed" });
      const auth = await admin.authenticate((req.headers["authorization"] as string | undefined) ?? (req.headers["x-api-key"] as string | undefined), r.scope);
      const m = r.pattern.exec(url.pathname)!;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
      let parsed: Record<string, unknown> | undefined;
      const out = await r.handler({ req, res, projectId: auth.projectId, params, query: url.searchParams, body: async () => (parsed ??= await readJson(req)) });
      send(res, 200, out);
    })().catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : e instanceof ForbiddenError ? 401 : e instanceof NotFoundError ? 404 : e instanceof ConfigError ? 400 : 500;
      if (!res.headersSent) send(res, status, { error: status === 500 ? "internal error" : (e as Error).message });
      if (status === 500) console.error(e);
    });
  });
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
