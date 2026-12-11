import { describe, expect, it } from "vitest";
import { MemoryStore } from "@kg/store";
import { SecretBox } from "@kg/config";
import { ForbiddenError, ConfigError } from "@kg/core";
import { Admin, hasScope } from "../src/index.js";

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
    const switched = await admin.switchRoute(s.id, "export-upload");
    expect(switched.route).toBe("export-upload");
  });

  it("pairs a code graph with an encrypted key", async () => {
    const { admin, project } = await setup();
    const p = await admin.pairCodeGraph(project.id, "http://localhost:8080/mcp", "cg_secret");
    expect(await admin.revealSecret(p.codeGraph!.credentialId)).toBe("cg_secret");
    expect((await admin.unpairCodeGraph(project.id)).codeGraph).toBeUndefined();
  });
});
