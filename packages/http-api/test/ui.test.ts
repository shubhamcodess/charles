import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isUiPath } from "../src/ui.js";
import { caller, startServer, TOKEN, type TestServer } from "./helpers.js";

/** A request with a path fetch would normalise (dot segments). */
function rawPath(base: string, path: string): Promise<{ status: number; body: string }> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("web UI serving", () => {
  let withUi: TestServer;
  let unbuilt: TestServer;
  let noUi: TestServer;
  let outside: string;
  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), "kg-ui-"));
    const dist = join(root, "dist");
    await mkdir(join(dist, "assets"), { recursive: true });
    await writeFile(join(dist, "index.html"), "<!doctype html><title>Knowledge</title><div id=root></div>");
    await writeFile(join(dist, "assets", "app-abc.js"), "console.log(1)");
    await writeFile(join(dist, "theme.js"), "/* theme */");
    outside = join(root, "secret.txt");
    await writeFile(outside, "not for the browser");
    withUi = await startServer({ operator: { token: TOKEN }, ui: { dir: dist } });
    unbuilt = await startServer({ operator: { token: TOKEN }, ui: { dir: join(root, "missing") } });
    noUi = await startServer({ operator: { token: TOKEN } });
  });
  afterAll(async () => {
    for (const s of [withUi, unbuilt, noUi]) await s.close();
  });

  it("keeps the API's paths out of the app", () => {
    expect(isUiPath("/")).toBe(true);
    expect(isUiPath("/o/org/p/prj/overview")).toBe(true);
    expect(isUiPath("/assets/app.js")).toBe(true);
    expect(isUiPath("/api/v1/whoami")).toBe(false);
    expect(isUiPath("/api")).toBe(false);
    expect(isUiPath("/mcp")).toBe(false);
    expect(isUiPath("/healthz")).toBe(false);
  });

  it("serves the app at / and at any app address, with a strict policy", async () => {
    const call = caller(withUi.base);
    for (const path of ["/", "/o/org_1/p/prj_1/overview", "/admin/system"]) {
      const r = await call("GET", path);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/text\/html/);
      expect(r.text).toContain("<title>Knowledge</title>");
      const csp = r.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("serves built files, caches hashed assets, and never answers a missing file with the app", async () => {
    const call = caller(withUi.base);
    const asset = await call("GET", "/assets/app-abc.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toMatch(/javascript/);
    expect(asset.headers.get("cache-control")).toMatch(/immutable/);
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff");
    const theme = await call("GET", "/theme.js");
    expect(theme.status).toBe(200);
    expect(theme.headers.get("cache-control")).not.toMatch(/immutable/);
    expect((await call("GET", "/assets/missing.js")).status).toBe(404);
    expect((await call("GET", "/favicon.ico")).status).toBe(404);
    expect((await call("HEAD", "/")).status).toBe(200);
    expect((await call("POST", "/", { body: {} })).status).toBe(405);
  });

  it("refuses paths that leave the built folder", async () => {
    for (const path of ["/../secret.txt", "/assets/../../secret.txt", "/%2e%2e/secret.txt", "/assets/%2e%2e%2f%2e%2e%2fsecret.txt", "/a%00.js"]) {
      const r = await rawPath(withUi.base, path);
      expect(r.body).not.toContain("not for the browser");
      if (path.endsWith(".txt") || path.endsWith(".js")) expect(r.status).toBe(404);
    }
  });

  it("keeps API answers as JSON beside the app", async () => {
    const call = caller(withUi.base);
    const missing = await call("GET", "/api/v1/nothing-here", { key: TOKEN });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toMatch(/json/);
    expect((await call("GET", "/healthz")).json).toMatchObject({ ok: true });
  });

  it("points to the API docs when there is no app, and says how to build one when it is missing", async () => {
    const home = await caller(noUi.base)("GET", "/");
    expect(home.status).toBe(302);
    expect(home.headers.get("location")).toBe("/api/v1/docs");
    const r = await caller(unbuilt.base)("GET", "/o/x/p/y/overview");
    expect(r.status).toBe(404);
    expect(r.json.error).toMatch(/pnpm build/);
    expect((await caller(unbuilt.base)("GET", "/")).status).toBe(302);
  });
});

describe("whoami for the app", () => {
  let s: TestServer;
  beforeAll(async () => {
    s = await startServer({ operator: { token: TOKEN } });
  });
  afterAll(async () => {
    await s.close();
  });

  it("names the project, its organization, the pairing and the caller's scopes, and never the code graph key", async () => {
    const call = caller(s.base);
    const org = await s.admin.createOrganization("Acme");
    const p = await s.admin.createProject(org.id, "Shop", "Orders and payments");
    await s.admin.pairCodeGraph(p.id, "http://localhost:9090/mcp", "graph-secret-key-0123456789", "shop");
    const reader = await s.admin.createApiKey(p.id, "reader", ["read"]);

    const asKey = await call("GET", "/api/v1/whoami", { key: reader.key });
    expect(asKey.status).toBe(200);
    expect(asKey.json).toMatchObject({
      projectId: p.id,
      keyName: "reader",
      operator: false,
      scopes: ["read"],
      project: { id: p.id, name: "Shop", organizationId: org.id, organizationName: "Acme" },
      codeGraph: { url: "http://localhost:9090/mcp", remoteProjectId: "shop" },
    });
    expect(asKey.text).not.toContain("graph-secret-key");

    const asOperator = await call("GET", "/api/v1/whoami", { key: TOKEN, headers: { "x-kg-project": p.id } });
    expect(asOperator.json).toMatchObject({ operator: true, scopes: ["admin"], project: { name: "Shop" } });

    const plain = await s.admin.createProject(org.id, "Plain");
    const op = await call("GET", "/api/v1/whoami", { key: TOKEN, headers: { "x-kg-project": plain.id } });
    expect(op.json.codeGraph).toBeNull();
  });
});
