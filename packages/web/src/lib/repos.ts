/** Choosing repositories from a token's list: what a choice writes into the source's fields. */

export interface PickedRepo { owner: string; name: string; fullName: string; private: boolean; archived: boolean; defaultBranch: string; cloneUrl: string; pushedAt?: string }

/** Repositories whose name or owner holds every word typed, keeping the list's order. */
export function filterRepos(repos: PickedRepo[], filter: string): PickedRepo[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? repos.filter((r) => words.every((w) => r.fullName.toLowerCase().includes(w))) : repos;
}

/**
 * A GitHub source holds one owner and a comma list of its repositories: a choice toggles the repository,
 * and one of another owner starts a new selection. A git source holds one repository: a choice sets its
 * clone URL and name, and clears the branch so the default is used until another is picked.
 */
export function pickRepo(kind: "github" | "git", values: Record<string, string>, r: PickedRepo): Record<string, string> {
  if (kind === "git") return { ...values, url: r.cloneUrl, repo: r.name, branch: "" };
  const same = (values.owner ?? "").toLowerCase() === r.owner.toLowerCase();
  const current = same ? (values.repos ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "*") : [];
  const has = current.some((x) => x.toLowerCase() === r.name.toLowerCase());
  const next = has ? current.filter((x) => x.toLowerCase() !== r.name.toLowerCase()) : [...current, r.name];
  return { ...values, owner: r.owner, repos: next.join(", ") };
}
