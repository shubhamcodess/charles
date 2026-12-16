import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@kg/store";
import { checkoutRoot, dataDirWarning, openRuntime, run, withEnvFile } from "../src/index.js";

describe("local setup", () => {
  it("reads a .env file under the shell, and the shell wins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kg-env-"));
    const file = join(dir, ".env");
    await writeFile(file, "# comment\nKG_NEO4J_PASSWORD=from-file\nKG_HTTP_PORT=8790\nKG_MODE=\"local\"\n");
    const r = withEnvFile({ KG_NEO4J_PASSWORD: "from-shell", PATH: "/bin" }, file);
    expect(r.loaded).toBe(file);
    expect(r.env).toEqual({ KG_NEO4J_PASSWORD: "from-shell", PATH: "/bin", KG_HTTP_PORT: "8790", KG_MODE: "local" });
  });

  it("leaves the environment alone without a .env file", () => {
    const env = { A: "1" };
    expect(withEnvFile(env, undefined)).toEqual({ env });
    expect(withEnvFile(env, join(tmpdir(), "no-such-folder", ".env"))).toEqual({ env });
  });

  it("finds the checkout this CLI runs from", () => {
    const root = checkoutRoot();
    expect(root).toBeDefined();
    expect(checkoutRoot(join(root!, "packages", "cli", "src"))).toBe(root);
  });

  it("warns when the data folder sits inside a git checkout", async () => {
    const repo = await mkdtemp(join(tmpdir(), "kg-repo-"));
    await mkdir(join(repo, ".git"));
    expect(dataDirWarning(join(repo, "data"))).toMatch(/inside the git checkout/);
    expect(dataDirWarning(join(repo, "data", "not-yet-created", "deeper"))).toMatch(/KG_DATA_DIR/);
    // A worktree has a .git file, not a folder.
    const worktree = await mkdtemp(join(tmpdir(), "kg-wt-"));
    await writeFile(join(worktree, ".git"), "gitdir: /somewhere\n");
    expect(dataDirWarning(join(worktree, "data"))).toBeDefined();
    const outside = await mkdtemp(join(tmpdir(), "kg-data-"));
    expect(dataDirWarning(outside)).toBeUndefined();
  });

  it("takes the arguments after the -- that pnpm passes through", async () => {
    const out: string[] = [];
    expect(await run(["--", "help"], { out: (l) => out.push(l), err: () => {}, env: {} })).toBe(0);
    expect(out.join("\n")).toMatch(/^kg: local knowledge graph/);
  });

  it("kg init prints the warning for a data folder inside a checkout", async () => {
    const repo = await mkdtemp(join(tmpdir(), "kg-repo-"));
    await mkdir(join(repo, ".git"));
    const err: string[] = [];
    const env = { KG_DATA_DIR: join(repo, "data"), KG_INFERENCE_MODE: "fake", KG_EMBED_DIMENSIONS: "64", KG_AUDIT: "false" };
    const code = await run(["init"], { out: () => {}, err: (l) => err.push(l), env, runtime: (s) => openRuntime(s, { store: new MemoryStore() }) });
    expect(code).toBe(0);
    expect(err.join("\n")).toMatch(/^Warning: Data folder .* is inside the git checkout/);
  });
});
