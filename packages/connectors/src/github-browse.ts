import { JsonClient, nextLink } from "./http.js";

/**
 * What a GitHub token can reach, for choosing repositories and a branch when a source is added. Read
 * only, capped, and never stored: the token is used for these calls and dropped.
 */

export interface ReachableRepo {
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  cloneUrl: string;
  pushedAt?: string;
}

export interface BrowseOptions {
  token: string;
  /** GitHub Enterprise Server's API address; github.com when absent. */
  apiUrl?: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** At most this many rows (default 300). */
  max?: number;
}

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** The API address to call: github.com's, or an https address the caller gave for GitHub Enterprise. */
export function githubApiUrl(apiUrl?: string): string {
  if (!apiUrl?.trim()) return "https://api.github.com";
  let u: URL;
  try {
    u = new URL(apiUrl.trim());
  } catch {
    throw new Error("the API address is not a URL");
  }
  if (u.protocol !== "https:") throw new Error("the API address must use https");
  if (u.username || u.password || u.search || u.hash) throw new Error("the API address must be a plain https address");
  return u.toString().replace(/\/$/, "");
}

function client(o: BrowseOptions): JsonClient {
  return new JsonClient({
    baseUrl: githubApiUrl(o.apiUrl), fetch: o.fetch, retries: 1,
    ...(o.signal ? { signal: o.signal } : {}),
    headers: { "User-Agent": "knowledge-layer", "X-GitHub-Api-Version": "2022-11-28", Authorization: `Bearer ${o.token}` },
  });
}

async function paged<T>(gh: JsonClient, first: string, max: number): Promise<{ rows: T[]; truncated: boolean }> {
  const rows: T[] = [];
  let url: string | undefined = first;
  while (url) {
    const r: { body: T[]; headers: Headers } = await gh.getWithHeaders(url);
    rows.push(...r.body);
    url = nextLink(r.headers.get("link"));
    if (rows.length >= max) return { rows: rows.slice(0, max), truncated: !!url || rows.length > max };
  }
  return { rows, truncated: false };
}

interface ApiRepo { name: string; full_name: string; owner: { login: string }; private: boolean; archived: boolean; default_branch: string; clone_url: string; pushed_at?: string }

/** Every repository the token can read (its own, collaborations and its organizations'), most recently pushed first. */
export async function listReachableRepos(o: BrowseOptions): Promise<{ repos: ReachableRepo[]; truncated: boolean }> {
  const gh = client(o);
  const { rows, truncated } = await paged<ApiRepo>(gh, gh.url("/user/repos", { per_page: 100, sort: "pushed", affiliation: "owner,collaborator,organization_member" }), o.max ?? 300);
  return {
    truncated,
    repos: rows.map((r) => ({
      owner: r.owner.login, name: r.name, fullName: r.full_name, private: r.private, archived: r.archived,
      defaultBranch: r.default_branch, cloneUrl: r.clone_url, ...(r.pushed_at ? { pushedAt: r.pushed_at } : {}),
    })),
  };
}

/** One repository's branches, its default branch first. */
export async function listBranches(o: BrowseOptions & { owner: string; repo: string }): Promise<{ defaultBranch: string; branches: Array<{ name: string; protected: boolean }>; truncated: boolean }> {
  if (!NAME.test(o.owner) || !NAME.test(o.repo)) throw new Error("owner and repository must be plain names such as acme and shop-api");
  const gh = client(o);
  const path = `/repos/${encodeURIComponent(o.owner)}/${encodeURIComponent(o.repo)}`;
  const repo = await gh.get<{ default_branch: string }>(path);
  const { rows, truncated } = await paged<{ name: string; protected: boolean }>(gh, gh.url(`${path}/branches`, { per_page: 100 }), o.max ?? 300);
  const branches = rows.map((b) => ({ name: b.name, protected: !!b.protected }));
  branches.sort((a, b) => (a.name === repo.default_branch ? -1 : b.name === repo.default_branch ? 1 : a.name.localeCompare(b.name)));
  return { defaultBranch: repo.default_branch, branches, truncated };
}
