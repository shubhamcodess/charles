import { mkdtemp, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@kg/store";
import { run, openRuntime } from "../src/index.js";
import { isLoopback, localOnly } from "../src/commands.js";
import { WeightsFiles } from "../src/weights.js";
import { loadSettings } from "@kg/config";
import { DEFAULT_WEIGHTS } from "@kg/ranking";

describe("kg command line", () => {
  it("sets up a project, syncs a folder and answers", async () => {
    const data = await mkdtemp(join(tmpdir(), "kg-cli-"));
    const docs = await mkdtemp(join(tmpdir(), "kg-cli-docs-"));
    await writeFile(join(docs, "deploy.md"), "# Deploy runbook\n\nDeploys to production need a green canary for 30 minutes before full rollout.\n");
    await writeFile(join(docs, "release.md"), "# Release policy\n\nAfter the March outage we decided that production deploys on Fridays are no longer allowed.\n");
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
    await expect(sh("sync", src, "--full", "--delta")).rejects.toThrow("usage: kg sync");
    await expect(sh("sync", src, "--delta")).rejects.toThrow("paused REST backfill");
    const synced = await sh("sync", src);
    expect(synced.out).toMatch(/documents 2 .*segments \+2/);
    expect(synced.out).not.toContain("decisions");
    const ask = await sh("ask", project, "How long must the canary stay green before rollout?");
    expect(ask.out).toContain("Deploy runbook");
    expect((await sh("source", "list", project)).out).toContain("runbooks");
    const cfg = JSON.parse((await sh("mcp-config", project)).out) as { mcpServers: Record<string, { url: string }> };
    expect(cfg.mcpServers.knowledge!.url).toBe("http://127.0.0.1:8790/mcp");
    // The timeline shows what the runbook says; decisions are recorded by hand, and the channel.
    const before = await sh("decisions", project, "Friday deploys");
    expect(before.out).toContain("Fridays are no longer allowed");
    expect(before.out).not.toContain("recorded");
    const first = await sh("decide", project, "Friday deploys are not allowed.", "--author", "Asha");
    const firstId = first.out.split(" ")[0]!;
    const decided = await sh("decide", project, "From now on Friday deploys are allowed again with a second reviewer.", "--author", "Asha", "--supersedes", firstId);
    expect(decided.code).toBe(0);
    expect(decided.out).toContain(`superseded: ${firstId}`);
    const after = (await sh("decisions", project, "Friday deploys")).out;
    expect(after).toContain("Fridays are no longer allowed");
    expect(after).toContain("recorded superseded");
    expect(after).toContain("recorded accepted");
    const posted = await sh("channel", "post", project, "--author", "Asha", "Canary length was agreed in the ops review.");
    expect(posted.out).toMatch(/^art_\w+: 1 segments/);
    expect((await sh("channel", "questions", project)).code).toBe(0);
    await expect(sh("channel", "answer", project, "q_nope", "--author", "Asha", "yes")).rejects.toThrow(/not found/);
    expect(JSON.parse((await sh("overview", project)).out).decisions.current).toBeGreaterThanOrEqual(1);
    // Learning to rank: one query with no feedback proposes nothing and applies nothing.
    expect((await sh("rank", "learn", project)).out).toContain("not enough feedback");
    expect((await sh("rank", "learn", project, "--apply")).code).toBe(1);
    expect((await sh("rank", "show", project)).out).toContain("default weights");
    // Conventions: none mined from a folder; a stored review candidate can be confirmed by a person.
    expect((await sh("conventions", "mine", project)).out).toContain("No repositories");
    await store.replaceConventions(project, "shop", "review", [{ id: "cnv_t1", projectId: project, repo: "shop", kind: "review", rule: 'Reviewers ask: "Log the order id."', support: 3, total: 3, examples: [], confirmed: false }]);
    expect((await sh("conventions", "list", project)).out).toContain("cnv_t1  shop  review candidate  3/3");
    await expect(sh("conventions", "confirm", project, "cnv_t1")).rejects.toThrow(/--author/);
    expect((await sh("conventions", "confirm", project, "cnv_t1", "--author", "Asha")).out).toContain("cnv_t1 confirmed");
    expect((await sh("conventions", "list", project, "--repo", "shop")).out).toContain("review confirmed");
    // Verification without a code graph: nothing to check, said plainly.
    const seg = /segment (seg_\w+)/.exec(ask.out)?.[1] ?? /(seg_\w+)/.exec(ask.out)![1]!;
    expect((await sh("verify", project, seg)).out).toContain(`${seg}  unverifiable`);
    expect((await sh("verify", project, seg, "--verdict", "supported", "--author", "Asha")).out).toContain("recorded supported");
    expect((await sh("verify", project, seg)).out).toContain(`${seg}  verified`);
    // Snapshot out, then into a second installation with another embedding size.
    const snap = join(await mkdtemp(join(tmpdir(), "kg-snap-")), "s");
    const exported = await sh("snapshot", "export", project, "--out", snap);
    expect(exported.out).toMatch(/segment \d+/);
    expect(exported.out).not.toContain("credential");
    const store2 = new MemoryStore();
    const env2 = { ...env, KG_DATA_DIR: await mkdtemp(join(tmpdir(), "kg-cli2-")), KG_EMBED_DIMENSIONS: "32" };
    const out2: string[] = [];
    const code2 = await run(["snapshot", "import", snap], { out: (l) => out2.push(l), err: () => {}, env: env2, runtime: (s) => openRuntime(s, { store: store2 }) });
    expect(code2).toBe(0);
    expect(out2.join("\n")).toMatch(/left out \d+ vectors .*\n.*queued to be embedded again/);
    expect(await store2.countSegments(project)).toBe(await store.countSegments(project));
    expect((await store2.listSources(project)).every((s) => !s.credentialId)).toBe(true);
    expect((await store2.listJobs(project)).some((j) => j.kind === "reembed")).toBe(true);
    expect((await sh("nonsense")).code).toBe(2);
  });

  it("keeps learned weights per project and ignores a damaged file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kg-w-"));
    const files = new WeightsFiles(dir, 0);
    expect(files.weights("prj_a")).toBeUndefined();
    const proposed = { ...DEFAULT_WEIGHTS, authority: 0.2 };
    await files.apply("prj_a", { queries: 12, pairs: 40, heldOut: { pairs: 8, before: 0.5, after: 0.75 }, current: DEFAULT_WEIGHTS, proposed, recommended: true, reason: "ok" });
    expect(files.weights("prj_a")?.authority).toBe(0.2);
    expect(files.weights("prj_b")).toBeUndefined();
    await writeFile(join(dir, "prj_a.json"), '{"weights":{"rerank":"lots"}}');
    expect(files.weights("prj_a")).toBeUndefined();
    await files.reset("prj_a");
    expect(files.weights("prj_a")).toBeUndefined();
    expect(() => files.weights("../etc")).toThrow(/bad project id/);
  });

  it("serves other machines only in central mode", async () => {
    expect(isLoopback("127.0.0.1") && isLoopback("localhost") && isLoopback("::1")).toBe(true);
    expect(isLoopback("0.0.0.0") || isLoopback("192.168.1.4")).toBe(false);
    const env = { KG_DATA_DIR: await mkdtemp(join(tmpdir(), "kg-cli-srv-")), KG_INFERENCE_MODE: "fake", KG_EMBED_DIMENSIONS: "32", KG_AUDIT: "false", KG_HTTP_HOST: "0.0.0.0", KG_HTTP_PORT: "0" };
    const store = new MemoryStore();
    await expect(run(["serve"], { out: () => {}, err: () => {}, env, runtime: (s) => openRuntime(s, { store }) })).rejects.toThrow(/KG_MODE=central/);
  });

  it("lets a container listen on every interface only when its port is published on the host's loopback", () => {
    expect(localOnly({ host: "0.0.0.0", publishedOnLoopback: true })).toBe(true);
    expect(localOnly({ host: "::", publishedOnLoopback: true })).toBe(true);
    expect(localOnly({ host: "0.0.0.0", publishedOnLoopback: false })).toBe(false);
    // A promise about the published port says nothing about a specific outside address.
    expect(localOnly({ host: "192.168.1.4", publishedOnLoopback: true })).toBe(false);
    expect(loadSettings({ KG_HTTP_PUBLISHED_ON_LOOPBACK: "true" }).http.publishedOnLoopback).toBe(true);
    expect(loadSettings({}).http.publishedOnLoopback).toBe(false);
  });
});
