import { createServer, type Server } from "node:http";
import type { startSignIn, finishSignIn } from "@kg/connectors";
import type { KnowledgeStore } from "@kg/store";
import type { Ranker } from "@kg/ranking";
import type { Admin } from "@kg/admin";
import { handleMcpHttp, type ToolContext } from "@kg/mcp-server";
import type { JobRunner } from "@kg/pipeline";
import type { Channel, Ledger, Verifier } from "@kg/ledger";
import { adminRoutes } from "./admin-routes.js";
import { contentRoutes, ledgerRoutes, verifyRoutes } from "./content-routes.js";
import { jobRoutes } from "./job-routes.js";
import { MediaLinks, mediaRoutes } from "./media-routes.js";
import { DOCS_PAGE, openApiDocument } from "./openapi.js";
import { opsRoutes, type SnapshotSettings, type WeightsStore } from "./ops-routes.js";
import { HANDLED, HttpError, isOperator, operatorRefusal, presentedCredential, readJson, route, send, sendHtml, statusOf, type Ctx, type OperatorOptions, type Route } from "./router.js";
import { signInRoutes } from "./signin-routes.js";
import { isUiPath, serveUi, type UiOptions } from "./ui.js";

export type { OperatorOptions } from "./router.js";
export type { SnapshotSettings, WeightsStore } from "./ops-routes.js";
export { openApiDocument } from "./openapi.js";
export type { UiOptions } from "./ui.js";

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
  /** Who the operator is (KG_ADMIN_TOKEN, or open on a local loopback server). Without it, no operator routes. */
  operator?: OperatorOptions;
  /** The data directory media blobs live under; without it, media routes answer 501. */
  dataDir?: string;
  /** The address people open this server at (KG_PUBLIC_URL); sign-ins come back to it. */
  publicUrl?: string;
  /** Calls the paired code-graph server once, for the connection test. */
  testCodeGraph?: (projectId: string) => Promise<Record<string, unknown>>;
  /** The MCP sign-in steps; tests replace them. */
  signInFlows?: { start: typeof startSignIn; finish: typeof finishSignIn };
  /** Calls GitHub for the repository and branch pickers; tests replace it. Defaults to the global fetch. */
  githubFetch?: typeof fetch;
  /** Learned ranking weights; without them, the rank routes answer 501. */
  weights?: WeightsStore;
  /** Snapshot download and upload; without it, those routes answer 501. */
  snapshots?: SnapshotSettings;
  /** The built web UI; without it (or before it is built), "/" goes to the API docs page. */
  ui?: UiOptions;
}

/** Every REST route, in the order they are listed in the OpenAPI document. */
export function apiRoutes(deps: HttpApiDeps, links = new MediaLinks()): Route[] {
  const routes: Route[] = [
    ...contentRoutes(deps),
    ...ledgerRoutes(deps),
    ...verifyRoutes(deps),
    ...jobRoutes(deps),
    ...mediaRoutes(deps, links),
    ...signInRoutes(deps),
    ...opsRoutes(deps),
    ...adminRoutes(deps),
  ];
  routes.push(
    route("GET", "/api/v1/whoami", "read", { tag: "Overview", summary: "Who the caller is: the project and its organization, the key's name and scopes, whether it is the operator, and the code-graph pairing" }, async ({ projectId, keyName, operator, viewer, scopes }) => {
      const project = await deps.admin.project(projectId);
      const org = (await deps.store.listOrganizations()).find((o) => o.id === project.organizationId);
      return {
        projectId,
        keyName,
        operator,
        scopes,
        ...(viewer ? { principals: viewer.principals } : {}),
        project: {
          id: project.id,
          name: project.name,
          ...(project.description ? { description: project.description } : {}),
          organizationId: project.organizationId,
          organizationName: org?.name ?? project.organizationId,
        },
        // Where the paired code graph lives, so the UI can open it; never its key or credential.
        codeGraph: project.codeGraph ? { url: project.codeGraph.url, ...(project.codeGraph.remoteProjectId ? { remoteProjectId: project.codeGraph.remoteProjectId } : {}) } : null,
      };
    }),
    route("GET", "/api/v1/openapi.json", "public", { tag: "Docs", summary: "This API as an OpenAPI 3.1 document" }, async () => openApiDocument(routes, deps.version)),
    route("GET", "/api/v1/docs", "public", { tag: "Docs", summary: "A page that lists the routes and can call them", produces: "text/html" }, async ({ res }) => {
      sendHtml(res, 200, DOCS_PAGE);
      return HANDLED;
    }),
  );
  return routes;
}

/**
 * The REST API and the MCP endpoint on one port. Project routes take a project key, or the operator
 * naming the project; organization and project management takes the operator.
 */
export function createHttpApi(deps: HttpApiDeps): Server {
  const { store, ranker, admin } = deps;
  const links = new MediaLinks();
  const routes = apiRoutes(deps, links);
  const op = deps.operator;

  return createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/healthz") return send(res, 200, { ok: true, version: deps.version ?? "0.1.0" });
      if (url.pathname === "/mcp") return handleMcpHttp(req, res, { store, ranker, admin, ...(deps.ledger ? { ledger: deps.ledger } : {}), ...(deps.channel ? { channel: deps.channel } : {}), ...(deps.verifier ? { verifier: deps.verifier } : {}), ...(deps.audit ? { audit: deps.audit } : {}), ...(deps.version ? { version: deps.version } : {}) });
      if (req.method === "GET" && (url.pathname === "/api/v1" || url.pathname === "/api/v1/")) {
        res.writeHead(302, { location: "/api/v1/docs" }).end();
        return;
      }
      if (isUiPath(url.pathname)) {
        if (deps.ui && (await serveUi(req, res, url.pathname, deps.ui))) return;
        if (req.method === "GET" && url.pathname === "/") {
          res.writeHead(302, { location: "/api/v1/docs" }).end();
          return;
        }
        return send(res, 404, { error: deps.ui ? "not found; the web UI is not built (run pnpm build)" : "not found" });
      }
      const matches = routes.filter((r) => r.pattern.test(url.pathname));
      if (!matches.length) return send(res, 404, { error: "not found" });
      const r = matches.find((m) => m.method === req.method);
      if (!r) return send(res, 405, { error: "method not allowed" });
      const m = r.pattern.exec(url.pathname)!;
      let params: Record<string, string>;
      try {
        params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
      } catch {
        throw new HttpError(400, "bad path");
      }

      const presented = presentedCredential(req);
      const operator = isOperator(req, presented, op);
      let who: Pick<Ctx, "projectId" | "keyName" | "viewer" | "operator" | "scopes">;
      if (r.access === "public") {
        who = { projectId: "", keyName: "", viewer: undefined, operator, scopes: operator ? ["admin"] : [] };
      } else if (r.access === "operator") {
        if (!operator) throw new HttpError(401, operatorRefusal(op));
        who = { projectId: "", keyName: "operator", viewer: operator && op?.central ? { principals: [] } : undefined, operator: true, scopes: ["admin"] };
      } else if (r.method === "GET" && r.path === "/api/v1/blobs/:id" && !presented && url.searchParams.has("sig")) {
        // A signed media link: the viewer was checked when the link was made.
        const projectId = links.check(params.id!, url.searchParams);
        if (!projectId) throw new HttpError(401, "the media link is wrong or has run out; ask for a new one");
        who = { projectId, keyName: "link", viewer: undefined, operator: false, scopes: ["read"] };
      } else if (operator) {
        const projectId = (req.headers["x-kg-project"] as string | undefined) ?? url.searchParams.get("project") ?? "";
        if (!projectId) throw new HttpError(400, "name the project with the x-kg-project header or ?project= when using the operator token");
        await admin.project(projectId);
        // In central mode the operator manages, and reads content only as someone with no principals.
        who = { projectId, keyName: "operator", viewer: op?.central ? { principals: [] } : undefined, operator: true, scopes: ["admin"] };
      } else {
        const auth = await admin.authenticate(presented, r.access);
        who = { projectId: auth.projectId, keyName: auth.key.name, viewer: auth.viewer, operator: false, scopes: auth.key.scopes };
      }

      let parsed: Record<string, unknown> | undefined;
      const out = await r.handler({ req, res, ...who, params, query: url.searchParams, body: async () => (parsed ??= await readJson(req)) });
      if (out !== HANDLED) send(res, 200, out);
    })().catch((e: unknown) => {
      const status = statusOf(e);
      if (!res.headersSent) send(res, status, { error: status === 500 ? "internal error" : (e as Error).message });
      else res.destroy();
      if (status === 500) console.error(e);
    });
  });
}
