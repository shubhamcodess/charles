import { NotFoundError, InputError, now, stableId, type Convention, type Instant, type Segment } from "@kg/core";
import type { Embedder } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";

/**
 * Conventions are mined, never invented. Commit rules are counted: a rule is reported only when
 * most commits in a repository follow it, with the count and examples. Review rules are clusters of
 * similar review comments across several pull requests; they stay candidates until a person
 * confirms them. The wording of a review rule is the most typical comment of its cluster, quoted,
 * so nothing is paraphrased by a model.
 */

export interface MiningOptions {
  /** Fewest commits in a repository before any commit rule is reported. */
  minCommits: number;
  /** Share of commits that must follow a rule. Some rules ask for more (see COMMIT_RULES). */
  minShare: number;
  /** Fewest review threads, from distinct pull requests, in one cluster. */
  minThreads: number;
  /** Cosine similarity for a comment to join a cluster. */
  similarity: number;
  conventionalCommit?: RegExp;
  clock?: () => Instant;
}

export const DEFAULT_MINING: MiningOptions = { minCommits: 10, minShare: 0.6, minThreads: 3, similarity: 0.8 };

const DEFAULT_CONVENTIONAL = /^(feat|fix|chore|docs|refactor|perf|test|build|ci|revert|style)(\([^)]+\))?!?:/;
const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/;
const SOURCE_FILE = /\.(java|kt|kts|scala|ts|tsx|js|jsx|cs|go|py|rb|php|swift|rs)$/;
const TEST_FILE = /(^|\/)(test|tests|__tests__|spec|specs)\/|[._-](test|spec)s?\.[a-z]+$|Tests?\.(java|kt|cs|swift)$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/;
const TRAILER = /^Signed-off-by:/m;
const MERGE = /^Merge (pull request|branch|remote-tracking)/;

export interface CommitInfo {
  title: string;
  body: string;
  files: string[];
  at?: Instant;
}

/** Title, body and changed files from a commit segment (see the git connector's text layout). */
export function commitInfo(text: string, at?: Instant): CommitInfo {
  const [title = "", ...rest] = text.split("\n\n");
  const filesAt = rest.findIndex((p) => p.startsWith("Files changed:"));
  const body = (filesAt >= 0 ? rest.slice(0, filesAt) : rest).join("\n\n").trim();
  const files = filesAt >= 0 ? rest[filesAt]!.split("\n").slice(1).map((l) => l.replace(/^- /, "").trim()).filter((f) => f && !f.startsWith("…")) : [];
  return { title: title.trim(), body, files, ...(at ? { at } : {}) };
}

interface CommitRule {
  key: string;
  /** Only commits this rule applies to count towards its total. */
  applies?: (c: CommitInfo) => boolean;
  holds: (c: CommitInfo) => boolean;
  share?: number;
  rule: (followed: CommitInfo[]) => string;
}

function summaryOf(title: string, conventional: RegExp): string {
  return title.replace(conventional, "").replace(TICKET, "").replace(/^[\s:\-–[\]]+/, "").trim();
}

function commitRules(conventional: RegExp): CommitRule[] {
  const isConventional = (c: CommitInfo) => conventional.test(c.title);
  return [
    {
      key: "conventional",
      holds: isConventional,
      rule: (f) => {
        const types = count(f.map((c) => /^(\w+)/.exec(c.title)?.[1] ?? "")).slice(0, 6).map(([t]) => t);
        return `Commit titles follow Conventional Commits, "type(scope): summary" (types used: ${types.join(", ")}).`;
      },
    },
    {
      key: "conventional-scope",
      applies: isConventional,
      holds: (c) => /^\w+\([^)]+\)/.test(c.title),
      rule: (f) => {
        const scopes = count(f.map((c) => /^\w+\(([^)]+)\)/.exec(c.title)?.[1] ?? "")).slice(0, 5).map(([s]) => s);
        return `Conventional commit titles name a scope (most used: ${scopes.join(", ")}).`;
      },
    },
    {
      key: "ticket-key",
      holds: (c) => TICKET.test(c.title),
      rule: (f) => {
        const first = f.filter((c) => new RegExp(`^(\\w+(\\([^)]+\\))?!?:\\s*)?\\[?${TICKET.source}`).test(c.title)).length;
        return first / f.length >= 0.8 ? "Commit titles put the ticket key first, after any type prefix (for example ABC-123)." : "Commit titles include the ticket key (for example ABC-123).";
      },
    },
    { key: "title-length", holds: (c) => c.title.length <= 72, share: 0.9, rule: () => "Commit titles are 72 characters or fewer." },
    {
      key: "imperative",
      holds: (c) => {
        const w = summaryOf(c.title, conventional).split(/\s+/)[0]?.toLowerCase() ?? "";
        return !!w && !/(ed|ing)$/.test(w) && !/^(adds|fixes|updates|removes|changes)$/.test(w);
      },
      share: 0.8,
      rule: () => 'Commit titles use the imperative ("add retry", not "added retry").',
    },
    {
      key: "lowercase-summary",
      holds: (c) => /^[a-z]/.test(summaryOf(c.title, conventional)),
      share: 0.8,
      rule: () => "The summary in a commit title starts with a lower-case letter.",
    },
    {
      key: "capitalised-summary",
      holds: (c) => /^[A-Z]/.test(summaryOf(c.title, conventional)),
      share: 0.8,
      rule: () => "The summary in a commit title starts with a capital letter.",
    },
    { key: "no-full-stop", holds: (c) => !/\.$/.test(c.title), share: 0.9, rule: () => "Commit titles do not end with a full stop." },
    { key: "body", holds: (c) => c.body.replace(/^[\w-]+:.*$/gm, "").trim().length > 0, rule: () => "Commits explain the change in a body under the title." },
    { key: "signed-off", holds: (c) => TRAILER.test(c.body), rule: () => "Commits carry a Signed-off-by trailer." },
    {
      key: "tests-with-code",
      applies: (c) => c.files.some((f) => SOURCE_FILE.test(f) && !TEST_FILE.test(f)),
      holds: (c) => c.files.some((f) => TEST_FILE.test(f)),
      rule: () => "Commits that change code also change tests.",
    },
  ];
}

function count(xs: string[]): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const x of xs) if (x) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
}

/** Commit rules that most commits in one repository follow. */
export function mineCommitConventions(projectId: string, repo: string, commits: CommitInfo[], o: MiningOptions = DEFAULT_MINING): Convention[] {
  const pool = commits.filter((c) => c.title && !MERGE.test(c.title) && !/^Revert "/.test(c.title));
  if (pool.length < o.minCommits) return [];
  const out: Convention[] = [];
  for (const r of commitRules(o.conventionalCommit ?? DEFAULT_CONVENTIONAL)) {
    const applicable = r.applies ? pool.filter(r.applies) : pool;
    if (applicable.length < o.minCommits) continue;
    const followed = applicable.filter(r.holds);
    if (followed.length / applicable.length < (r.share ?? o.minShare)) continue;
    const dates = followed.map((c) => c.at).filter((d): d is Instant => !!d).sort();
    out.push({
      id: stableId("cnv", projectId, repo, "commit", r.key), projectId, repo, kind: "commit", rule: r.rule(followed),
      support: followed.length, total: applicable.length, examples: newestFirst(followed).slice(0, 3).map((c) => c.title), confirmed: false,
      ...(dates.length ? { firstSeen: dates[0]!, lastSeen: dates[dates.length - 1]! } : {}),
    });
  }
  return out;
}

function newestFirst(cs: CommitInfo[]): CommitInfo[] {
  return [...cs].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}

export interface ReviewComment {
  /** Review-thread artifact id. */
  threadId: string;
  pr: string;
  reviewer?: string;
  text: string;
  at?: Instant;
  url?: string;
}

/** The first comment of a review thread (the one that asks for something), without the header line. */
export function reviewComment(seg: Segment, pr: string, url?: string): ReviewComment | undefined {
  const parts = seg.text.split("\n\n").slice(1);
  const first = parts[0];
  if (!first) return undefined;
  const m = /^([^:\n]{1,60}):\s+([\s\S]+)$/.exec(first);
  const text = (m ? m[2]! : first).trim();
  // Approvals and one-word remarks are not conventions.
  if (text.split(/\s+/).length < 4 || /^(lgtm|looks good|nice|thanks|\+1)\b/i.test(text)) return undefined;
  return { threadId: seg.artifactId, pr, text, ...(m ? { reviewer: m[1]!.trim() } : {}), ...(seg.validFrom ? { at: seg.validFrom } : {}), ...(url ? { url } : {}) };
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** First sentence, trimmed, as the rule's wording. */
function firstSentence(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  const cut = /^(.{20,200}?[.!?])(\s|$)/.exec(s)?.[1] ?? s.slice(0, 200);
  return cut.length < s.length && !/[.!?]$/.test(cut) ? `${cut}…` : cut;
}

/**
 * Review rules: comments that say the same thing on several pull requests. Greedy clustering on
 * embeddings (each comment joins the closest cluster above the threshold, else starts one); a
 * cluster counts when it spans `minThreads` distinct pull requests. Its id comes from its most
 * typical comment, so a candidate a person rejected is not offered again while that comment leads.
 */
export async function mineReviewConventions(projectId: string, repo: string, comments: ReviewComment[], embedder: Embedder, o: MiningOptions = DEFAULT_MINING, reviewed: Convention[] = []): Promise<Convention[]> {
  if (comments.length < o.minThreads) return [];
  const vectors = await embedder.embed(comments.map((c) => ({ text: c.text })), "document");
  const clusters: Array<{ members: number[]; centroid: number[] }> = [];
  comments.forEach((_, i) => {
    const v = vectors[i]!;
    let best = -1;
    let bestSim = o.similarity;
    clusters.forEach((cl, j) => {
      const sim = cosine(v, cl.centroid);
      if (sim >= bestSim) {
        best = j;
        bestSim = sim;
      }
    });
    if (best < 0) clusters.push({ members: [i], centroid: [...v] });
    else {
      const cl = clusters[best]!;
      cl.members.push(i);
      cl.centroid = cl.centroid.map((x, k) => x + (v[k]! - x) / cl.members.length);
    }
  });
  // A reviewed rule (confirmed or rejected) that a cluster restates blocks a new candidate for it.
  const reviewedVectors = reviewed.length ? await embedder.embed(reviewed.map((r) => ({ text: r.rule })), "document") : [];
  const out: Convention[] = [];
  for (const cl of clusters) {
    const prs = new Set(cl.members.map((i) => comments[i]!.pr));
    if (prs.size < o.minThreads) continue;
    if (reviewedVectors.some((rv) => cosine(rv, cl.centroid) >= o.similarity)) continue;
    const medoid = cl.members.reduce((a, b) => (cosine(vectors[b]!, cl.centroid) > cosine(vectors[a]!, cl.centroid) ? b : a));
    const lead = comments[medoid]!;
    const dates = cl.members.map((i) => comments[i]!.at).filter((d): d is Instant => !!d).sort();
    out.push({
      id: stableId("cnv", projectId, repo, "review", lead.threadId), projectId, repo, kind: "review",
      rule: `Reviewers ask: "${firstSentence(lead.text)}"`,
      support: prs.size, total: prs.size,
      examples: cl.members.slice(0, 3).map((i) => `#${comments[i]!.pr}${comments[i]!.reviewer ? ` ${comments[i]!.reviewer}` : ""}: ${firstSentence(comments[i]!.text)}`),
      confirmed: false,
      ...(dates.length ? { firstSeen: dates[0]!, lastSeen: dates[dates.length - 1]! } : {}),
    });
  }
  return out.sort((a, b) => b.support - a.support);
}

export interface MiningReport {
  repos: Array<{ repo: string; commits: number; commitRules: number; reviewComments: number; reviewCandidates: number }>;
}

/** Mine every repository of a project and replace the unreviewed candidates. */
export async function mineConventions(store: KnowledgeStore, projectId: string, embedder: Embedder, opts: Partial<MiningOptions> = {}): Promise<MiningReport> {
  const o = { ...DEFAULT_MINING, ...opts };
  const report: MiningReport = { repos: [] };
  const commitsByRepo = new Map<string, CommitInfo[]>();
  for (const s of await store.listSegments(projectId, { kinds: ["commit"] })) {
    if (!s.repo) continue;
    const list = commitsByRepo.get(s.repo) ?? [];
    list.push(commitInfo(s.text, s.validFrom));
    commitsByRepo.set(s.repo, list);
  }
  const threads = await store.listArtifacts(projectId, { kinds: ["review-thread"] });
  const threadById = new Map(threads.map((t) => [t.id, t]));
  const commentsByRepo = new Map<string, ReviewComment[]>();
  for (const s of await store.listSegments(projectId, { kinds: ["review-thread"] })) {
    const a = threadById.get(s.artifactId);
    if (!a?.repo) continue;
    const pr = String(a.metadata?.["pr"] ?? a.externalId.split("/thread:")[0]);
    const c = reviewComment(s, pr, a.url);
    if (!c) continue;
    const list = commentsByRepo.get(a.repo) ?? [];
    list.push(c);
    commentsByRepo.set(a.repo, list);
  }
  const existing = await store.listConventions(projectId);
  // A rule whose id a person already reviewed keeps that verdict, so it is neither replaced nor counted as new.
  const reviewedIds = new Set(existing.filter((c) => c.confirmed || c.rejected).map((c) => c.id));
  for (const repo of new Set([...commitsByRepo.keys(), ...commentsByRepo.keys()])) {
    const commits = commitsByRepo.get(repo) ?? [];
    const comments = commentsByRepo.get(repo) ?? [];
    const reviewed = existing.filter((c) => c.repo === repo && c.kind === "review" && (c.confirmed || c.rejected));
    const commitRules = mineCommitConventions(projectId, repo, commits, o).filter((r) => !reviewedIds.has(r.id));
    const reviewRules = (await mineReviewConventions(projectId, repo, comments, embedder, o, reviewed)).filter((r) => !reviewedIds.has(r.id));
    await store.replaceConventions(projectId, repo, "commit", commitRules);
    await store.replaceConventions(projectId, repo, "review", reviewRules);
    report.repos.push({ repo, commits: commits.length, commitRules: commitRules.length, reviewComments: comments.length, reviewCandidates: reviewRules.length });
  }
  return report;
}

/**
 * A person's verdict on a convention: confirm (optionally in better words), reject, or reopen a
 * verdict given by mistake, which makes it a candidate again. Commit rules are counted from history,
 * so they can be rejected or reopened but not confirmed or reworded: a confirmed rule is never
 * re-mined, and its count would stop following the history.
 */
export async function reviewConvention(store: KnowledgeStore, projectId: string, id: string, verdict: "confirm" | "reject" | "reopen", by: string, rule?: string, clock: () => Instant = now): Promise<Convention> {
  const c = (await store.listConventions(projectId)).find((x) => x.id === id);
  if (!c) throw new NotFoundError("convention", id);
  const wording = rule?.trim();
  if (c.kind === "commit" && verdict === "confirm") throw new InputError("a commit rule is counted from history; it can be rejected or reopened, not confirmed");
  if (wording && verdict !== "confirm") throw new InputError("only a confirmed rule takes new wording");
  if (wording && wording.length > 300) throw new InputError("the rule's wording must be 300 characters or fewer");
  const updated = await store.reviewConvention(id, { confirmed: verdict === "confirm", rejected: verdict === "reject", reviewedBy: by, reviewedAt: clock(), ...(wording ? { rule: wording } : {}) });
  return updated!;
}
