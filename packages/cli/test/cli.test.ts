import { mkdtemp, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@kg/store";
import { run, openRuntime } from "../src/index.js";

describe("kg command line", () => {
  it("sets up a project, syncs a folder and answers", async () => {
    const data = await mkdtemp(join(tmpdir(), "kg-cli-"));
    const docs = await mkdtemp(join(tmpdir(), "kg-cli-docs-"));
    await writeFile(join(docs, "deploy.md"), "# Deploy runbook\n\nDeploys to production need a green canary for 30 minutes before full rollout.\n");
    const store = new MemoryStore();
    const env = { KG_DATA_DIR: data, KG_INFERENCE_MODE: "fake", KG_EMBED_DIMENSIONS: "64", KG_AUDIT: "false", GH_TOKEN: "ghp_example" };
    const sh = async (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await run(argv, { out: (l) => out.push(l), err: (l) => err.push(l), env, readSecret: async () => "stdin-secret", runtime: (s) => openRuntime(s, { store }) });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };

    const init = await sh("init");
    expect(init.code).toBe(0);
    expect((await stat(join(data, "master.key"))).mode & 0o777).toBe(0o600);
    const org = (await sh("org", "create", "Acme")).out;
    const project = (await sh("project", "create", "--org", org, "Shop")).out;
    const key = await sh("key", "create", project, "--scope", "read");
    expect(key.out).toMatch(/^kgp_/);
    expect(key.err).toContain("shown once");

    // Secrets never go on argv.
    await expect(sh("source", "add", project, "--kind", "github", "--name", "gh", "--root", "owner=acme", "--root", "token=abc")).rejects.toThrow(/looks like a secret/);
    const gh = await sh("source", "add", project, "--kind", "github", "--name", "gh", "--root", "owner=acme", "--secret-env", "GH_TOKEN");
    expect(gh.code).toBe(0);
    const cred = (await store.getSource(gh.out))!.credentialId!;
    expect((await store.getCredential(cred))!.ciphertext).not.toContain("ghp_example");

    const src = (await sh("source", "add", project, "--kind", "folder", "--name", "runbooks", "--root", `path=${docs}`, "--schedule", "daily")).out;
    const synced = await sh("sync", src);
    expect(synced.out).toMatch(/documents 1 .*segments \+1/);
    const ask = await sh("ask", project, "How long must the canary stay green before rollout?");
    expect(ask.out).toContain("Deploy runbook");
    expect((await sh("source", "list", project)).out).toContain("runbooks");
    const cfg = JSON.parse((await sh("mcp-config", project)).out) as { mcpServers: Record<string, { url: string }> };
    expect(cfg.mcpServers.knowledge!.url).toBe("http://127.0.0.1:8790/mcp");
    expect((await sh("nonsense")).code).toBe(2);
  });
});
