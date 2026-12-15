import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { repoNameFromUrl, toInstant } from "@kg/core";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent } from "./types.js";
import { convertText, isRepoDoc, kindForPath, titleFromPath } from "./files.js";

interface GitCursor {
  head: string;
}

export interface GitMirror {
  gitDir: string;
  repo: string;
  head: string;
  url?: string;
}

export interface GitRunner {
  run(args: string[], opts?: { cwd?: string; env?: Record<string, string> }): Promise<string>;
}

/** Runs git with the token passed through GIT_CONFIG_* environment variables, never on the command line. */
export const systemGit: GitRunner = {
  run(args, opts = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, { cwd: opts.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env } });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
        else reject(new Error(`git ${args[0]} failed (${code}): ${Buffer.concat(err).toString("utf8").slice(0, 500)}`));
      });
    });
  },
};

const FS = "\x1f";
const RS = "\x1e";

export function authEnv(token: string | undefined): Record<string, string> {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

/** Web URL for a commit on common hosts, or undefined. */
export function commitUrl(repoUrl: string, sha: string): string | undefined {
  const m = /^(?:https?:\/\/|git@)([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(repoUrl);
  if (!m) return undefined;
  return `https://${m[1]}/${m[2]}/commit/${sha}`;
}

/**
 * A git repository read through bare mirrors this tool owns (never the user's working copies),
 * cloned with a token from the source's credential, or a local repository path (route "local").
 * Each commit becomes an artifact with its message and diff (for the git chain), and documentation
 * files in the tree (Markdown, ADRs, diagrams-as-code) become documents. Source code itself is not
 * ingested: the code graph owns code structure.
 */
export class GitConnector implements Connector {
  readonly kind = "git";
  constructor(private readonly git: GitRunner = systemGit) {}

  private readonly mirrors = new WeakMap<ConnectorContext, Promise<GitMirror>>();

  /** Clone or fetch the mirror once per sync run and resolve the branch head. */
  mirror(ctx: ConnectorContext): Promise<GitMirror> {
    let m = this.mirrors.get(ctx);
    if (!m) {
      m = this.openMirror(ctx);
      this.mirrors.set(ctx, m);
    }
    return m;
  }

  private async openMirror(ctx: ConnectorContext): Promise<GitMirror> {
    const { url, path: localPath, branch: wantBranch } = ctx.source.root;
    const env = authEnv(await ctx.secret());
    let gitDir: string;
    if (localPath) gitDir = localPath;
    else {
      if (!url) throw new Error("git source needs root.url or root.path");
      gitDir = join(ctx.workDir, "mirror.git");
      if (!existsSync(gitDir)) {
        await mkdir(ctx.workDir, { recursive: true });
        await this.git.run(["clone", "--mirror", "--quiet", "--", url, gitDir], { env });
      } else {
        await this.git.run(["remote", "update", "--prune"], { cwd: gitDir, env });
      }
    }
    const repo = ctx.source.root.repo ?? repoNameFromUrl(url ?? localPath!);
    const branch = wantBranch ?? (await this.defaultBranch(gitDir));
    const head = (await this.git.run(["rev-parse", branch], { cwd: gitDir })).trim();
    return { gitDir, repo, head, url };
  }

  /** Source files at the head (for a thin code lexicon when no code graph is paired). */
  async *sourceFiles(ctx: ConnectorContext, extensions: Set<string>): AsyncIterable<{ repo: string; path: string; content: string; commit: string }> {
    const { gitDir, repo, head } = await this.mirror(ctx);
    const files = (await this.git.run(["ls-tree", "-r", "--name-only", head], { cwd: gitDir }))
      .split("\n")
      .filter((p) => p && extensions.has(p.split(".").pop()?.toLowerCase() ?? "") && !/(^|\/)(node_modules|vendor|dist|build|target|generated)\//.test(p));
    for (const path of files) yield { repo, path, content: await this.git.run(["show", `${head}:${path}`], { cwd: gitDir }), commit: head };
  }

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const { gitDir, repo, head, url } = await this.mirror(ctx);
    const prev: GitCursor | undefined = cursor ? (JSON.parse(cursor) as GitCursor) : undefined;
    if (prev?.head === head) return;
    const prevReachable = prev ? await this.isAncestor(gitDir, prev.head, head) : false;
    const range = prevReachable ? `${prev!.head}..${head}` : head;
    const maxCommits = Number(ctx.source.root.maxCommits ?? 20000);

    // Commits, newest first.
    const log = await this.git.run(["log", range, `--max-count=${maxCommits}`, "--no-color", "--no-merges", `--format=${RS}%H${FS}%an${FS}%ae${FS}%aI${FS}%P${FS}%s${FS}%b${FS}`, "-p", "-U0", "--no-ext-diff"], { cwd: gitDir });
    for (const doc of parseGitLog(log, repo, url)) yield { type: "document", doc };

    // Documentation files.
    if (prevReachable) {
      const changes = await this.git.run(["diff", "--name-status", "-M", prev!.head, head], { cwd: gitDir });
      for (const line of changes.split("\n").filter(Boolean)) {
        const [status, a, b] = line.split("\t");
        if (status?.startsWith("R")) {
          if (isRepoDoc(a!)) yield { type: "deleted", externalId: `file:${repo}:${a}` };
          if (isRepoDoc(b!)) yield* this.fileEvent(gitDir, head, b!, repo, url);
        } else if (status === "D") {
          if (isRepoDoc(a!)) yield { type: "deleted", externalId: `file:${repo}:${a}` };
        } else if (a && isRepoDoc(a)) yield* this.fileEvent(gitDir, head, a, repo, url);
      }
    } else {
      const files = (await this.git.run(["ls-tree", "-r", "--name-only", head], { cwd: gitDir })).split("\n").filter((p) => p && isRepoDoc(p));
      for (const f of files) yield* this.fileEvent(gitDir, head, f, repo, url);
      yield { type: "inventory", externalIds: files.map((f) => `file:${repo}:${f}`) };
    }
    yield { type: "entities", entities: [{ kind: "repository", key: repo, name: repo }] };
    yield { type: "cursor", cursor: JSON.stringify({ head } satisfies GitCursor) };
  }

  private async *fileEvent(gitDir: string, head: string, path: string, repo: string, url?: string): AsyncIterable<ConnectorEvent> {
    const content = await this.git.run(["show", `${head}:${path}`], { cwd: gitDir });
    const conv = convertText(path, content);
    if (!conv) return;
    const kind = kindForPath(path) ?? "document";
    const web = url ? commitUrl(url, head)?.replace(/\/commit\/[0-9a-f]+$/, `/blob/${head}/${path}`) : undefined;
    const doc: CanonicalDocument = {
      externalId: `file:${repo}:${path}`, kind, title: conv.title ?? titleFromPath(path), authors: [], repo, commit: head,
      blocks: conv.blocks.map((b) => ({ ...b, locator: { ...b.locator, path, commit: head } })),
      ...(web ? { url: web } : {}),
    };
    yield { type: "document", doc };
  }

  private async defaultBranch(gitDir: string): Promise<string> {
    const ref = await this.git.run(["symbolic-ref", "--quiet", "HEAD"], { cwd: gitDir }).catch(() => "");
    return ref.trim().replace(/^refs\/heads\//, "") || "main";
  }

  private async isAncestor(gitDir: string, a: string, b: string): Promise<boolean> {
    try {
      await this.git.run(["merge-base", "--is-ancestor", a, b], { cwd: gitDir });
      return true;
    } catch {
      return false;
    }
  }
}

/** Parse `git log -p -U0` output in the format above into commit documents. */
export function parseGitLog(log: string, repo: string, repoUrl?: string): CanonicalDocument[] {
  const docs: CanonicalDocument[] = [];
  for (const rec of log.split(RS)) {
    if (!rec.trim()) continue;
    const parts = rec.split(FS);
    if (parts.length < 8) continue;
    const [sha, name, email, date, parents, subject, body] = parts as [string, string, string, string, string, string, string];
    const diff = parts.slice(7).join(FS).replace(/^\n+/, "");
    const files = [...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((m) => m[2]!);
    const text = [subject.trim(), body.trim(), files.length ? `Files changed:\n${files.slice(0, 60).map((f) => `- ${f}`).join("\n")}${files.length > 60 ? `\n- … ${files.length - 60} more` : ""}` : ""]
      .filter(Boolean)
      .join("\n\n");
    const web = repoUrl ? commitUrl(repoUrl, sha) : undefined;
    docs.push({
      externalId: `commit:${sha}`, kind: "commit", title: subject.trim() || sha.slice(0, 12), authors: [name || email], createdAt: toInstant(date), updatedAt: toInstant(date),
      repo, commit: sha, diff, blocks: [{ headingPath: [], text, standalone: true, author: name, at: toInstant(date), locator: { commit: sha } }],
      metadata: { parents: parents.split(" ").filter(Boolean), email },
      ...(web ? { url: web } : {}),
    });
  }
  return docs;
}
