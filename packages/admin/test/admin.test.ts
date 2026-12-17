import { describe, expect, it } from "vitest";
import { MemoryStore } from "@kg/store";
import { SecretBox } from "@kg/config";
import { ForbiddenError, ConfigError, ConflictError, InputError, NotFoundError } from "@kg/core";
import { Admin, hasScope, publicApiKey, publicProject } from "../src/index.js";

async function setup() {
  const store = new MemoryStore();
  const admin = new Admin(store, new SecretBox(SecretBox.generateKey()));
  const org = await admin.createOrganization("Acme");
  const project = await admin.createProject(org.id, "Payments");
  return { store, admin, project };
}

describe("admin", () => {
  it("creates keys that authenticate by scope and can be revoked", async () => {
    const { admin, project, store } = await setup();
    const { key, record } = await admin.createApiKey(project.id, "agent", ["read"]);
    expect(key.startsWith("kgp_")).toBe(true);
    expect(JSON.stringify(await store.listApiKeys(project.id))).not.toContain(key);
    expect((await admin.authenticate(`Bearer ${key}`)).projectId).toBe(project.id);
    await expect(admin.authenticate(key, "write")).rejects.toBeInstanceOf(ForbiddenError);
    await admin.revokeApiKey(project.id, record.id);
    await expect(admin.authenticate(key)).rejects.toBeInstanceOf(ForbiddenError);
    expect(hasScope(["admin"], "write")).toBe(true);
  });

  it("stores source secrets encrypted and checks routes", async () => {
    const { admin, project, store } = await setup();
    const s = await admin.addSource({ projectId: project.id, kind: "jira", name: "PAY", root: { baseUrl: "https://x.atlassian.net", jql: "project = PAY" }, secret: { kind: "atlassian-token", value: "me@x.com:tok123" } });
    expect(s.route).toBe("rest-token");
    const cred = await store.getCredential(s.credentialId!);
    expect(cred!.ciphertext).not.toContain("tok123");
    expect(await admin.revealSecret(s.credentialId!)).toBe("me@x.com:tok123");
    await expect(admin.addSource({ projectId: project.id, kind: "github", name: "x", route: "mcp-oauth", root: {} })).rejects.toBeInstanceOf(ConfigError);
    const again = await admin.switchRoute(s.id, "rest-token", { kind: "atlassian-token", value: "me@x.com:tok456" });
    expect(again.credentialId).not.toBe(s.credentialId);
    expect(await store.getCredential(s.credentialId!)).toBeUndefined();
    expect(await admin.revealSecret(again.credentialId!)).toBe("me@x.com:tok456");
    const switched = await admin.switchRoute(s.id, "mcp-oauth", undefined, { mcpUrl: "https://mcp.example/v1/mcp" });
    expect(switched.scopeGeneration).toBe(3);
    await expect(admin.switchRoute(s.id, "rest-token", undefined, { siteId: "other" })).rejects.toThrow(/migration/);
    expect(switched.route).toBe("mcp-oauth");
    // The API token is no sign-in, so it goes; the root keeps its fields and gains the MCP address.
    expect(switched.credentialId).toBeUndefined();
    expect(await store.getCredential(again.credentialId!)).toBeUndefined();
    expect(switched.root).toEqual({ baseUrl: "https://x.atlassian.net", jql: "project = PAY", mcpUrl: "https://mcp.example/v1/mcp" });
    expect((await admin.switchRoute(s.id, "export-upload")).route).toBe("export-upload");
  });

  it("edits a source's fields, keeps its token and restarts the cursor only when the root changes", async () => {
    const { admin, project, store } = await setup();
    const s = await admin.addSource({ projectId: project.id, kind: "confluence", name: "iris", root: { baseUrl: "https://c.example/spaces/TI/pages/1/Page", space: "Tax Invoicing" }, secret: { kind: "atlassian-pat", value: "pat" } });
    await store.upsertSource({ ...s, cursor: "{\"lastModified\":\"2026-01-01\"}" });
    const renamed = await admin.updateSource(s.id, { name: " IRIS ", schedule: "daily" });
    expect(renamed).toMatchObject({ name: "IRIS", schedule: "daily", cursor: "{\"lastModified\":\"2026-01-01\"}", credentialId: s.credentialId });
    const fixed = await admin.updateSource(s.id, { root: { baseUrl: "https://c.example", space: "TI", pageId: "1" } });
    expect(fixed.root).toEqual({ baseUrl: "https://c.example", space: "TI", pageId: "1" });
    expect(fixed.cursor).toBeUndefined();
    expect(fixed.credentialId).toBe(s.credentialId);
    expect((await admin.updateSource(s.id, { clear: ["space"] })).root).toEqual({ baseUrl: "https://c.example", pageId: "1" });
    expect(fixed.scopeGeneration).toBe(2);
    expect((await admin.updateSource(s.id, { name: "again" })).scopeGeneration).toBe(3);
    await expect(admin.updateSource(s.id, { root: { siteId: "other" } })).rejects.toBeInstanceOf(ConfigError);
    const pilot = await admin.addSource({ projectId: project.id, kind: "confluence", name: "pilot", root: { baseUrl: "https://c.example", scopeMode: "single", pageId: "7" } });
    await expect(admin.updateSource(pilot.id, { root: { pageId: "8" } })).rejects.toBeInstanceOf(ConfigError);
    expect((await admin.updateSource(pilot.id, { name: "pilot 2" })).root.pageId).toBe("7");
    await expect(admin.updateSource(s.id, { name: " " })).rejects.toBeInstanceOf(InputError);
    await expect(admin.updateSource(s.id, { schedule: "whenever" })).rejects.toBeInstanceOf(InputError);
    await expect(admin.updateSource("src_none", { name: "x" })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("pairs a code graph with an encrypted key", async () => {
    const { admin, project } = await setup();
    const p = await admin.pairCodeGraph(project.id, "http://localhost:8080/mcp", "cg_secret");
    expect(await admin.revealSecret(p.codeGraph!.credentialId)).toBe("cg_secret");
    expect((await admin.unpairCodeGraph(project.id)).codeGraph).toBeUndefined();
  });

  it("lists credentials without values, with what uses them, and deletes only unused ones", async () => {
    const { admin, project, store } = await setup();
    const s = await admin.addSource({ projectId: project.id, kind: "github", name: "shop", root: { repo: "acme/shop" }, secret: { kind: "github-pat", value: "ghp_secretvalue" } });
    await admin.pairCodeGraph(project.id, "http://localhost:8080/mcp", "cg_secret");
    const loose = await admin.putSecret(project.id, "other", "left over", "loose_secret");
    const list = await admin.listCredentials(project.id);
    expect(JSON.stringify(list)).not.toMatch(/ghp_secretvalue|cg_secret|loose_secret|ciphertext/);
    expect(list.find((c) => c.id === s.credentialId)?.usedBy).toEqual([{ type: "source", id: s.id, name: "shop" }]);
    expect(list.find((c) => c.kind === "code-graph-key")?.usedBy[0]?.type).toBe("code-graph");
    await expect(admin.deleteCredential(project.id, s.credentialId!)).rejects.toBeInstanceOf(ConflictError);
    await admin.deleteCredential(project.id, loose.id);
    expect(await store.getCredential(loose.id)).toBeUndefined();
    await expect(admin.deleteCredential(project.id, loose.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("shows keys and pairings without secrets, refuses a bad code-graph URL", async () => {
    const { admin, project } = await setup();
    const { record } = await admin.createApiKey(project.id, "agent", ["read"]);
    expect(publicApiKey(record)).not.toHaveProperty("hash");
    const p = await admin.pairCodeGraph(project.id, "http://localhost:8080/mcp", "cg_secret", "remote-1");
    expect(publicProject(p).codeGraph).toEqual({ url: "http://localhost:8080/mcp", remoteProjectId: "remote-1", hasKey: true });
    await expect(admin.pairCodeGraph(project.id, "not a url", "k")).rejects.toBeInstanceOf(ConfigError);
    await expect(admin.pairCodeGraph(project.id, "file:///etc/passwd", "k")).rejects.toBeInstanceOf(ConfigError);
  });

  it("deletes an organization only once its projects are gone", async () => {
    const { admin, project, store } = await setup();
    await expect(admin.deleteOrganization(project.organizationId)).rejects.toBeInstanceOf(ConflictError);
    await admin.createApiKey(project.id, "agent", ["read"]);
    await admin.deleteProject(project.id);
    expect(await store.getProject(project.id)).toBeUndefined();
    expect(await store.listApiKeys(project.id)).toEqual([]);
    await admin.deleteOrganization(project.organizationId);
    expect(await store.listOrganizations()).toEqual([]);
    await expect(admin.deleteOrganization(project.organizationId)).rejects.toBeInstanceOf(NotFoundError);
  });
});
