import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { caller, startServer, TOKEN, type TestServer } from "./helpers.js";

/** A request with headers fetch will not set (Host, Origin). */
function raw(base: string, path: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; body: string }> {
  const u = new URL(base + path);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("operator sign-in", () => {
  let open: TestServer;
  let tokened: TestServer;
  let central: TestServer;
  let none: TestServer;
  beforeAll(async () => {
    open = await startServer({ operator: { open: true } });
    tokened = await startServer({ operator: { token: TOKEN } });
    central = await startServer({ operator: { token: TOKEN, central: true } }, { central: true });
    none = await startServer();
  });
  afterAll(async () => {
    for (const s of [open, tokened, central, none]) await s.close();
  });

  it("lets this machine act as the operator on an open local server", async () => {
    const call = caller(open.base);
    expect((await call("GET", "/api/v1/admin/organizations")).status).toBe(200);
    const port = new URL(open.base).port;
    expect((await raw(open.base, "/api/v1/admin/organizations", { host: `localhost:${port}` })).status).toBe(200);
    // A DNS-rebound name and a cross-site page are not "this machine".
    expect((await raw(open.base, "/api/v1/admin/organizations", { host: `evil.example:${port}` })).status).toBe(401);
    expect((await raw(open.base, "/api/v1/admin/organizations", { host: `127.0.0.1:${port}`, origin: "https://evil.example" })).status).toBe(401);
    expect((await raw(open.base, "/api/v1/admin/organizations", { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}` })).status).toBe(200);
  });

  it("asks for the token when one is set, and a project key is never the operator", async () => {
    const call = caller(tokened.base);
    expect((await call("GET", "/api/v1/admin/organizations")).status).toBe(401);
    expect((await call("GET", "/api/v1/admin/organizations", { key: "wrong-token" })).status).toBe(401);
    expect((await call("GET", "/api/v1/admin/organizations", { key: TOKEN })).status).toBe(200);
    expect((await call("GET", "/api/v1/admin/organizations", { headers: { "x-api-key": TOKEN } })).status).toBe(200);
    const org = await tokened.admin.createOrganization("Org");
    const p = await tokened.admin.createProject(org.id, "Shop");
    const key = (await tokened.admin.createApiKey(p.id, "owner", ["admin"])).key;
    const refused = await call("GET", "/api/v1/admin/organizations", { key });
    expect(refused.status).toBe(401);
    expect(refused.json.error).toMatch(/KG_ADMIN_TOKEN/);
    // The operator calls project routes by naming the project.
    expect((await call("GET", "/api/v1/sources", { key: TOKEN })).status).toBe(400);
    expect((await call("GET", "/api/v1/sources", { key: TOKEN, headers: { "x-kg-project": p.id } })).status).toBe(200);
    expect((await call("GET", `/api/v1/sources?project=${p.id}`, { key: TOKEN })).status).toBe(200);
    expect((await call("GET", "/api/v1/sources", { key: TOKEN, headers: { "x-kg-project": "prj_missing" } })).status).toBe(404);
    const who = await call("GET", "/api/v1/whoami", { key: TOKEN, headers: { "x-kg-project": p.id } });
    expect(who.json).toMatchObject({ projectId: p.id, keyName: "operator", operator: true });
  });

  it("reads content in central mode only as someone with no principals", async () => {
    const call = caller(central.base);
    const org = await central.admin.createOrganization("Org");
    const p = await central.admin.createProject(org.id, "Shop");
    const who = await call("GET", "/api/v1/whoami", { key: TOKEN, headers: { "x-kg-project": p.id } });
    expect(who.json.principals).toEqual([]);
  });

  it("tells the operator what this server offers, and no one else", async () => {
    const local = await caller(open.base)("GET", "/api/v1/admin/server");
    expect(local.status).toBe(200);
    expect(local.json).toEqual({ mode: "local", snapshots: false, codeGraphTest: false, localPaths: true });
    const c = await caller(central.base)("GET", "/api/v1/admin/server", { key: TOKEN });
    expect(c.json).toMatchObject({ mode: "central", snapshots: false, localPaths: false });
    expect((await caller(tokened.base)("GET", "/api/v1/admin/server")).status).toBe(401);
    const withAll = await startServer({
      operator: { open: true },
      snapshots: { blobRoot: "/tmp/none", workDir: "/tmp/none" },
      testCodeGraph: async () => ({}),
      publicUrl: "https://knowledge.example",
    });
    try {
      expect((await caller(withAll.base)("GET", "/api/v1/admin/server")).json).toEqual({ mode: "local", snapshots: true, codeGraphTest: true, localPaths: true, publicUrl: "https://knowledge.example" });
    } finally {
      await withAll.close();
    }
  });

  it("has no operator at all without operator settings", async () => {
    const r = await caller(none.base)("GET", "/api/v1/admin/organizations");
    expect(r.status).toBe(401);
  });
});

describe("admin API", () => {
  let s: TestServer;
  let call: ReturnType<typeof caller>;
  const op = { key: TOKEN };
  beforeAll(async () => {
    s = await startServer({
      operator: { token: TOKEN },
      testCodeGraph: async (projectId) => {
        if (projectId.endsWith("x")) throw new Error("connection refused");
        return { repositories: 2 };
      },
    });
    call = caller(s.base);
  });
  afterAll(() => s.close());

  it("creates and lists organizations and projects, and deletes them in order", async () => {
    const org = await call("POST", "/api/v1/admin/organizations", { ...op, body: { name: "Acme" } });
    expect(org.status).toBe(200);
    expect((await call("POST", "/api/v1/admin/organizations", { ...op, body: {} })).status).toBe(400);
    const p = await call("POST", "/api/v1/admin/projects", { ...op, body: { organizationId: org.json.id, name: "Payments", description: "the payments team" } });
    expect(p.status).toBe(200);
    expect((await call("GET", "/api/v1/admin/organizations", op)).json.map((o: { name: string }) => o.name)).toContain("Acme");
    expect((await call("GET", `/api/v1/admin/projects?org=${org.json.id}`, op)).json).toHaveLength(1);
    const one = await call("GET", `/api/v1/admin/projects/${p.json.id}`, op);
    expect(one.json.name).toBe("Payments");
    expect(one.json.counts).toMatchObject({ sources: 0, keys: 0 });
    expect((await call("DELETE", `/api/v1/admin/organizations/${org.json.id}`, op)).status).toBe(409);
    expect((await call("DELETE", `/api/v1/admin/projects/${p.json.id}`, op)).status).toBe(200);
    expect((await call("GET", `/api/v1/admin/projects/${p.json.id}`, op)).status).toBe(404);
    expect((await call("DELETE", `/api/v1/admin/organizations/${org.json.id}`, op)).status).toBe(200);
    expect((await call("DELETE", `/api/v1/admin/organizations/${org.json.id}`, op)).status).toBe(404);
  });

  it("issues keys once, lists them without hashes, and revokes them", async () => {
    const org = await s.admin.createOrganization("Keys");
    const p = await s.admin.createProject(org.id, "P");
    const made = await call("POST", `/api/v1/admin/projects/${p.id}/keys`, { ...op, body: { name: "agent", scopes: ["read"] } });
    expect(made.status).toBe(200);
    expect(made.json.key).toMatch(/\S{20,}/);
    expect(made.json.record.hash).toBeUndefined();
    expect((await call("POST", `/api/v1/admin/projects/${p.id}/keys`, { ...op, body: { name: "x", scopes: ["root"] } })).status).toBe(400);
    const list = await call("GET", `/api/v1/admin/projects/${p.id}/keys`, op);
    expect(list.text).not.toContain(made.json.key);
    expect(list.json[0]).not.toHaveProperty("hash");
    expect((await call("GET", "/api/v1/whoami", { key: made.json.key })).json.keyName).toBe("agent");
    expect((await call("DELETE", `/api/v1/admin/projects/${p.id}/keys/${made.json.record.id}`, op)).status).toBe(200);
    expect((await call("GET", "/api/v1/whoami", { key: made.json.key })).status).toBe(401);
  });

  it("pairs the code graph without ever returning its key, and tests the connection", async () => {
    const org = await s.admin.createOrganization("Graph");
    const p = await s.admin.createProject(org.id, "P");
    const secret = "cg-secret-value-123";
    expect((await call("PUT", `/api/v1/admin/projects/${p.id}/code-graph`, { ...op, body: { url: "not a url", apiKey: secret } })).status).toBe(400);
    const paired = await call("PUT", `/api/v1/admin/projects/${p.id}/code-graph`, { ...op, body: { url: "http://127.0.0.1:9100/mcp", apiKey: secret } });
    expect(paired.status).toBe(200);
    expect(paired.json.codeGraph).toEqual({ url: "http://127.0.0.1:9100/mcp", hasKey: true });
    const creds = await call("GET", `/api/v1/admin/projects/${p.id}/credentials`, op);
    expect(creds.json[0]).toMatchObject({ kind: "code-graph-key", usedBy: [{ type: "code-graph" }] });
    expect((await call("DELETE", `/api/v1/admin/projects/${p.id}/credentials/${creds.json[0].id}`, op)).status).toBe(409);
    expect((await call("POST", `/api/v1/admin/projects/${p.id}/code-graph/test`, op)).json).toEqual({ ok: true, repositories: 2 });
    for (const path of [`/api/v1/admin/projects/${p.id}`, `/api/v1/admin/projects/${p.id}/credentials`, "/api/v1/admin/projects"]) {
      expect((await call("GET", path, op)).text).not.toContain(secret);
    }
    expect((await call("DELETE", `/api/v1/admin/projects/${p.id}/code-graph`, op)).status).toBe(200);
    expect((await call("GET", `/api/v1/admin/projects/${p.id}/credentials`, op)).json).toEqual([]);
  });
});

describe("OpenAPI and docs", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({ operator: { open: true } });
  });
  afterAll(() => s.close());

  it("describes every route the server answers, and serves a plain docs page", async () => {
    const call = caller(s.base);
    const doc = await call("GET", "/api/v1/openapi.json");
    expect(doc.status).toBe(200);
    expect(doc.json.openapi).toBe("3.1.0");
    const { apiRoutes } = await import("../src/server.js");
    const routes = apiRoutes({ store: s.store, admin: s.admin } as never);
    for (const r of routes) {
      const op = doc.json.paths[r.path.replace(/:(\w+)/g, "{$1}")]?.[r.method.toLowerCase()];
      expect(op, `${r.method} ${r.path}`).toBeDefined();
      expect(op.summary).toBeTruthy();
    }
    expect(doc.json.paths["/api/v1/admin/organizations"].post.requestBody.content["application/json"].schema.required).toEqual(["name"]);
    expect(doc.json.paths["/api/v1/admin/organizations"].get.security).toEqual([{ operatorToken: [] }]);
    const page = await call("GET", "/api/v1/docs");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toMatch(/text\/html/);
    expect(page.headers.get("content-security-policy")).toMatch(/default-src 'none'/);
    expect(page.text).toContain("openapi.json");
    expect(page.text).not.toMatch(/innerHTML/);
    const home = await call("GET", "/");
    expect(home.status).toBe(302);
    expect(home.headers.get("location")).toBe("/api/v1/docs");
  });
});
