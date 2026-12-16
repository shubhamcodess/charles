import { existsSync, readFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

type Env = Record<string, string | undefined>;

/**
 * Settings from a `.env` file laid under the shell's environment: a variable set in the shell always
 * wins. Docker Compose reads the same file, so the CLI and the database see the same password and
 * data folder. A missing file changes nothing.
 */
export function withEnvFile(env: Env, file: string | undefined): { env: Env; loaded?: string } {
  if (!file || !existsSync(file)) return { env };
  const fromFile = parseEnv(readFileSync(file, "utf8"));
  const merged: Env = { ...env };
  for (const [k, v] of Object.entries(fromFile)) if (merged[k] === undefined) merged[k] = v;
  return { env: merged, loaded: file };
}

/** The repository checkout this CLI runs from (the folder with pnpm-workspace.yaml), if any. */
export function checkoutRoot(from = dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * A data folder inside a git working tree is lost with `git clean -fdx`, a fresh clone or a removed
 * worktree. Returns the warning to print, or undefined when the folder is outside every checkout.
 */
export function dataDirWarning(dataDir: string): string | undefined {
  let dir = resolve(dataDir);
  const { root } = parse(dir);
  for (;;) {
    if (existsSync(join(dir, ".git"))) {
      return `Data folder ${resolve(dataDir)} is inside the git checkout ${dir}; git clean -fdx, a fresh clone or a removed worktree would delete it. Set KG_DATA_DIR to a folder outside any checkout (default ~/.knowledge-layer).`;
    }
    if (dir === root) return undefined;
    dir = dirname(dir);
  }
}
