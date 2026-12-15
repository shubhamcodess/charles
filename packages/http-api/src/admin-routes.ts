import { NotFoundError, type KeyScope } from "@kg/core";
import { publicApiKey, publicProject } from "@kg/admin";
import { HttpError, route, str, strs, type Route } from "./router.js";
import type { HttpApiDeps } from "./server.js";

const SCOPES: KeyScope[] = ["read", "write", "admin"];

/**
 * The operator's routes: organizations, projects, keys, the code-graph pairing and credentials. They
 * set up what the project-scoped routes then work in, so they never take a project key.
 */
export function adminRoutes(deps: HttpApiDeps): Route[] {
  const { store, admin } = deps;
  const project = async (id: string) => publicProject(await admin.project(id));

  return [
    route("GET", "/api/v1/admin/server", "operator", { tag: "Admin", summary: "What this server offers the operator: its mode, snapshots, the connection test and its public address" }, async () => ({
      mode: deps.operator?.central ? "central" : "local",
      snapshots: !!deps.snapshots && !deps.operator?.central,
      codeGraphTest: !!deps.testCodeGraph,
      // Whether sources may name this machine's disk (a folder, a local clone, an export on disk).
      localPaths: !deps.operator?.central,
      ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}),
    })),
    route("GET", "/api/v1/admin/organizations", "operator", { tag: "Admin", summary: "List organizations" }, async () => store.listOrganizations()),
    route("POST", "/api/v1/admin/organizations", "operator", { tag: "Admin", summary: "Create an organization", body: { name: "*string" } }, async ({ body }) =>
      admin.createOrganization(str((await body()).name, "name")!),
    ),
    route("DELETE", "/api/v1/admin/organizations/:id", "operator", { tag: "Admin", summary: "Delete an organization that has no projects (409 otherwise)" }, async ({ params }) => {
      await admin.deleteOrganization(params.id!);
      return { deleted: params.id };
    }),

    route("GET", "/api/v1/admin/projects", "operator", { tag: "Admin", summary: "List projects", query: { org: "string, organization id" } }, async ({ query }) =>
      (await store.listProjects(query.get("org") ?? undefined)).map(publicProject),
    ),
    route("POST", "/api/v1/admin/projects", "operator", { tag: "Admin", summary: "Create a project", body: { organizationId: "*string", name: "*string", description: "string" } }, async ({ body }) => {
      const b = await body();
      return publicProject(await admin.createProject(str(b.organizationId, "organizationId")!, str(b.name, "name")!, str(b.description, "description", false)));
    }),
    route("GET", "/api/v1/admin/projects/:id", "operator", { tag: "Admin", summary: "Describe a project: pairing, and what deleting it would remove" }, async ({ params }) => {
      const p = await project(params.id!);
      const [sources, keys, credentials, jobs, segments, decisions] = await Promise.all([
        store.listSources(p.id),
        store.listApiKeys(p.id),
        store.listCredentials(p.id),
        store.listJobs(p.id),
        store.countSegments(p.id),
        store.listDecisions(p.id),
      ]);
      const jobStates: Record<string, number> = {};
      for (const j of jobs) jobStates[j.state] = (jobStates[j.state] ?? 0) + 1;
      return {
        ...p,
        counts: { sources: sources.length, keys: keys.filter((k) => !k.revoked).length, credentials: credentials.length, segments, decisions: decisions.length },
        jobs: jobStates,
      };
    }),
    route("DELETE", "/api/v1/admin/projects/:id", "operator", { tag: "Admin", summary: "Delete a project and everything in it (sources, content, keys, credentials, jobs, logs)" }, async ({ params }) => {
      await admin.deleteProject(params.id!);
      deps.ranker.invalidate(params.id!);
      return { deleted: params.id };
    }),

    route("GET", "/api/v1/admin/projects/:id/keys", "operator", { tag: "Admin", summary: "List a project's API keys (no hashes, no plaintext)" }, async ({ params }) => {
      await admin.project(params.id!);
      return (await store.listApiKeys(params.id!)).map(publicApiKey);
    }),
    route(
      "POST",
      "/api/v1/admin/projects/:id/keys",
      "operator",
      { tag: "Admin", summary: "Create an API key; the plaintext is in this response only", body: { name: "string", scopes: "string[], read|write|admin", principals: "string[], user:<id>|group:<name>|security:<level>|role:<name>|*" } },
      async ({ params, body }) => {
        const b = await body();
        const scopes = strs(b.scopes);
        for (const s of scopes) if (!(SCOPES as string[]).includes(s)) throw new HttpError(400, `scopes must be among ${SCOPES.join(", ")}`);
        const { key, record } = await admin.createApiKey(params.id!, str(b.name, "name", false) ?? "agent", scopes.length ? (scopes as KeyScope[]) : ["read"], strs(b.principals));
        return { key, record: publicApiKey(record) };
      },
    ),
    route("DELETE", "/api/v1/admin/projects/:id/keys/:keyId", "operator", { tag: "Admin", summary: "Revoke an API key" }, async ({ params }) => {
      await admin.revokeApiKey(params.id!, params.keyId!);
      return { revoked: params.keyId };
    }),

    route(
      "PUT",
      "/api/v1/admin/projects/:id/code-graph",
      "operator",
      { tag: "Admin", summary: "Pair the project with a code-graph project; the key is stored encrypted and never returned", body: { url: "*string, the code graph's MCP URL", apiKey: "*string", remoteProjectId: "string" } },
      async ({ params, body }) => {
        const b = await body();
        const p = await admin.pairCodeGraph(params.id!, str(b.url, "url")!, str(b.apiKey, "apiKey")!, str(b.remoteProjectId, "remoteProjectId", false));
        deps.ranker.invalidate(p.id);
        return publicProject(p);
      },
    ),
    route("DELETE", "/api/v1/admin/projects/:id/code-graph", "operator", { tag: "Admin", summary: "Unpair the code graph and delete its stored key" }, async ({ params }) => {
      const p = await admin.unpairCodeGraph(params.id!);
      deps.ranker.invalidate(p.id);
      return publicProject(p);
    }),
    route("POST", "/api/v1/admin/projects/:id/code-graph/test", "operator", { tag: "Admin", summary: "Test the connection to the paired code graph" }, async ({ params }) => {
      const p = await admin.project(params.id!);
      if (!p.codeGraph) throw new NotFoundError("code-graph pairing for project", p.id);
      if (!deps.testCodeGraph) throw new HttpError(501, "connection tests are not available on this server");
      try {
        return { ok: true, ...(await deps.testCodeGraph(p.id)) };
      } catch (e) {
        // The message is the client's (refused, timed out, 401); the stored key is never in it.
        return { ok: false, error: String((e as Error).message ?? e).slice(0, 300) };
      }
    }),

    route("GET", "/api/v1/admin/projects/:id/credentials", "operator", { tag: "Admin", summary: "List credentials: kind, label and what uses each, never the value" }, async ({ params }) =>
      admin.listCredentials(params.id!),
    ),
    route("DELETE", "/api/v1/admin/projects/:id/credentials/:credentialId", "operator", { tag: "Admin", summary: "Delete a credential nothing uses (409 when a source or the pairing uses it)" }, async ({ params }) => {
      await admin.deleteCredential(params.id!, params.credentialId!);
      return { deleted: params.credentialId };
    }),
  ];
}
