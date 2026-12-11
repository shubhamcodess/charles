import { toInstant } from "@kg/core";
import { markdownSections } from "@kg/inference";
import { JsonClient, nextLink } from "./http.js";
import { blocksFromConverted } from "./files.js";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent, DocumentBlock, DocumentReference } from "./types.js";

interface GhUser { login: string }
interface GhPull {
  number: number; title: string; body: string | null; html_url: string; state: string; user: GhUser | null;
  created_at: string; updated_at: string; merged_at: string | null; closed_at: string | null;
  head: { ref: string; sha: string }; base: { ref: string; repo: { name: string; full_name: string } };
  merge_commit_sha: string | null; labels?: Array<{ name: string }>;
}
interface GhReviewComment {
  id: number; in_reply_to_id?: number; body: string; user: GhUser | null; path: string; line: number | null; original_line: number | null;
  start_line?: number | null; commit_id: string; original_commit_id: string; created_at: string; html_url: string; diff_hunk?: string;
}
interface GhIssueComment { id: number; body: string; user: GhUser | null; created_at: string; html_url: string }
interface GhReview { id: number; body: string | null; state: string; user: GhUser | null; submitted_at: string | null; html_url: string }
interface GhCommit { sha: string }

type Cursor = Record<string, string>;

/**
 * Pull requests and their review threads from github.com (or GitHub Enterprise via root.apiUrl),
 * read with a fine-grained PAT that needs read access to contents, pull requests and metadata.
 * root: { owner, repos: "a,b" or "*" }. Incremental by `updated_at` per repository.
 */
export class GitHubConnector implements Connector {
  readonly kind = "github";

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const { owner, repos = "*", apiUrl = "https://api.github.com" } = ctx.source.root;
    if (!owner) throw new Error("github source needs root.owner");
    const token = await ctx.secret();
    const gh = new JsonClient({
      baseUrl: apiUrl, fetch: ctx.fetch, signal: ctx.signal,
      headers: { "User-Agent": "knowledge-layer", "X-GitHub-Api-Version": "2022-11-28", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    const state: Cursor = cursor ? (JSON.parse(cursor) as Cursor) : {};
    const names = repos === "*" ? await this.listRepos(gh, owner) : repos.split(",").map((r) => r.trim()).filter(Boolean);
    for (const repo of names) {
      const since = state[repo];
      let newest = since;
      for await (const pr of this.pullsUpdatedSince(gh, owner, repo, since)) {
        for (const doc of await this.readPull(gh, owner, repo, pr)) yield { type: "document", doc };
        if (!newest || pr.updated_at > newest) newest = pr.updated_at;
      }
      if (newest) state[repo] = newest;
      yield { type: "cursor", cursor: JSON.stringify(state) };
    }
  }

  private async listRepos(gh: JsonClient, owner: string): Promise<string[]> {
    const out: string[] = [];
    let url: string | undefined = gh.url(`/orgs/${owner}/repos`, { per_page: 100, type: "all" });
    try {
      while (url) {
        const r: { body: Array<{ name: string; archived: boolean }>; headers: Headers } = await gh.getWithHeaders(url);
        out.push(...r.body.filter((x) => !x.archived).map((x) => x.name));
        url = nextLink(r.headers.get("link"));
      }
    } catch {
      url = gh.url(`/users/${owner}/repos`, { per_page: 100 });
      while (url) {
        const r: { body: Array<{ name: string; archived: boolean }>; headers: Headers } = await gh.getWithHeaders(url);
        out.push(...r.body.filter((x) => !x.archived).map((x) => x.name));
        url = nextLink(r.headers.get("link"));
      }
    }
    return out;
  }

  private async *pullsUpdatedSince(gh: JsonClient, owner: string, repo: string, since: string | undefined): AsyncIterable<GhPull> {
    let url: string | undefined = gh.url(`/repos/${owner}/${repo}/pulls`, { state: "all", sort: "updated", direction: "desc", per_page: 100 });
    while (url) {
      const r: { body: GhPull[]; headers: Headers } = await gh.getWithHeaders(url);
      for (const pr of r.body) {
        if (since && pr.updated_at <= since) return;
        yield pr;
      }
      url = nextLink(r.headers.get("link"));
    }
  }

  private async all<T>(gh: JsonClient, path: string): Promise<T[]> {
    const out: T[] = [];
    let url: string | undefined = gh.url(path, { per_page: 100 });
    while (url) {
      const r: { body: T[]; headers: Headers } = await gh.getWithHeaders(url);
      out.push(...r.body);
      url = nextLink(r.headers.get("link"));
    }
    return out;
  }

  async readPull(gh: JsonClient, owner: string, repo: string, pr: GhPull): Promise<CanonicalDocument[]> {
    const base = `/repos/${owner}/${repo}`;
    const [reviewComments, issueComments, reviews, commits] = await Promise.all([
      this.all<GhReviewComment>(gh, `${base}/pulls/${pr.number}/comments`),
      this.all<GhIssueComment>(gh, `${base}/issues/${pr.number}/comments`),
      this.all<GhReview>(gh, `${base}/pulls/${pr.number}/reviews`),
      this.all<GhCommit>(gh, `${base}/pulls/${pr.number}/commits`),
    ]);
    return pullDocuments(owner, repo, pr, { reviewComments, issueComments, reviews, commits });
  }
}

const who = (u: GhUser | null) => u?.login ?? "ghost";

/** Turn one PR and its comments into a PR document plus one document per review thread. */
export function pullDocuments(
  owner: string,
  repo: string,
  pr: GhPull,
  parts: { reviewComments: GhReviewComment[]; issueComments: GhIssueComment[]; reviews: GhReview[]; commits: GhCommit[] },
): CanonicalDocument[] {
  const prId = `pr:${repo}#${pr.number}`;
  const outcome = pr.merged_at ? "merged" : pr.state === "closed" ? "closed without merge" : "open";
  const header = `Pull request #${pr.number} in ${owner}/${repo} (${outcome}). ${pr.head.ref} → ${pr.base.ref}.`;
  const desc = pr.body?.trim() ? blocksFromConverted(markdownSections(pr.body)) : [];
  const blocks: DocumentBlock[] = [
    { headingPath: [], text: `${pr.title}\n\n${header}`, at: toInstant(pr.created_at), author: who(pr.user) },
    ...desc,
    ...parts.reviews.filter((r) => r.body?.trim()).map((r): DocumentBlock => ({
      headingPath: ["Review"], text: `${who(r.user)} ${r.state.toLowerCase().replace(/_/g, " ")}: ${r.body!.trim()}`, kind: "comment", standalone: true,
      author: who(r.user), at: toInstant(r.submitted_at),
    })),
    ...parts.issueComments.filter((c) => c.body.trim()).map((c): DocumentBlock => ({
      headingPath: ["Discussion"], text: `${who(c.user)}: ${c.body.trim()}`, kind: "comment", standalone: true, author: who(c.user), at: toInstant(c.created_at),
    })),
  ];
  const refs: DocumentReference[] = [
    ...parts.commits.map((c): DocumentReference => ({ type: "artifact", externalId: `commit:${c.sha}`, sourceKind: "git" })),
    ...(pr.merge_commit_sha && pr.merged_at ? [{ type: "artifact", externalId: `commit:${pr.merge_commit_sha}`, sourceKind: "git" } as DocumentReference] : []),
  ];
  const authors = [...new Set([who(pr.user), ...parts.reviews.map((r) => who(r.user))])];
  const docs: CanonicalDocument[] = [{
    externalId: prId, kind: "pull-request", title: pr.title, url: pr.html_url, authors, repo,
    createdAt: toInstant(pr.created_at), updatedAt: toInstant(pr.updated_at), blocks, references: refs,
    metadata: { number: pr.number, state: outcome, head: pr.head.ref, base: pr.base.ref, labels: (pr.labels ?? []).map((l) => l.name), mergedAt: pr.merged_at },
  }];

  // Review threads: a root inline comment plus its replies, anchored to a file and line at a commit.
  const roots = parts.reviewComments.filter((c) => !c.in_reply_to_id);
  for (const root of roots) {
    const replies = parts.reviewComments.filter((c) => c.in_reply_to_id === root.id).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const thread = [root, ...replies];
    const line = root.line ?? root.original_line ?? undefined;
    const outdated = root.line === null;
    const text = [
      `Review thread on ${root.path}${line ? ` line ${line}` : ""} in PR #${pr.number}${outdated ? " (code has since changed)" : ""}.`,
      ...thread.map((c) => `${who(c.user)}: ${c.body.trim()}`),
    ].join("\n\n");
    docs.push({
      externalId: `${prId}/thread:${root.id}`, kind: "review-thread", title: `Review: ${root.path}${line ? `:${line}` : ""} (#${pr.number})`, url: root.html_url,
      authors: [...new Set(thread.map((c) => who(c.user)))], repo, createdAt: toInstant(root.created_at), updatedAt: toInstant(thread[thread.length - 1]!.created_at),
      commit: root.original_commit_id,
      blocks: [{
        headingPath: [], text, kind: "comment", standalone: true, author: who(root.user), at: toInstant(root.created_at),
        locator: { path: root.path, commit: root.original_commit_id, ...(line ? { lineStart: root.start_line ?? line, lineEnd: line } : {}) },
      }],
      references: [{ type: "artifact", externalId: prId }],
      metadata: { pr: pr.number, outdated, diffHunk: root.diff_hunk },
    });
  }
  return docs;
}
