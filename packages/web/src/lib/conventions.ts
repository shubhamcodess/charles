/** A convention as the API returns it (D-072, D-102). */
export interface Convention {
  id: string;
  repo?: string;
  rule: string;
  kind: "commit" | "review";
  support: number;
  total: number;
  examples: string[];
  firstSeen?: string;
  lastSeen?: string;
  confirmed: boolean;
  rejected?: boolean;
  reviewedBy?: string;
  reviewedAt?: string;
}

export type ConventionState = "waiting" | "rule" | "rejected";

/**
 * Where a convention stands: a review rule waits for a person until confirmed; a commit rule is the
 * project's from its count alone; anything a person rejected is "not a rule".
 */
export function conventionState(c: Pick<Convention, "kind" | "confirmed" | "rejected">): ConventionState {
  if (c.rejected) return "rejected";
  if (c.kind === "commit" || c.confirmed) return "rule";
  return "waiting";
}

const ASK = /^Reviewers ask: "([\s\S]*)"$/;

/** The reviewers' own words from a mined review rule, or undefined once a person reworded it. */
export function reviewAsk(rule: string): string | undefined {
  return ASK.exec(rule)?.[1];
}

/** How strongly the history backs a convention, in words. */
export function supportLine(c: Pick<Convention, "kind" | "support" | "total">): string {
  if (c.kind === "commit") return `Followed by ${c.support} of ${c.total} commits`;
  return `Asked on ${c.support} pull request${c.support === 1 ? "" : "s"}`;
}

/** Share of commits that follow a commit rule, as a whole percentage. */
export const share = (c: Pick<Convention, "support" | "total">) => (c.total ? Math.round((c.support / c.total) * 100) : 0);

/** One mined review example, "#67 Priya: Please add…", split into its pull request, reviewer and words. */
export function reviewExample(e: string): { pr?: string; reviewer?: string; text: string } {
  const m = /^#(\S+)(?: ([^:]{1,60}))?: ([\s\S]+)$/.exec(e);
  return m ? { pr: m[1]!, ...(m[2] ? { reviewer: m[2] } : {}), text: m[3]! } : { text: e };
}

/** Repositories in the order the page lists them: most conventions first, then by name. */
export function reposOf(list: Array<Pick<Convention, "repo">>): string[] {
  const count = new Map<string, number>();
  for (const c of list) if (c.repo) count.set(c.repo, (count.get(c.repo) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([r]) => r);
}

/** Order inside a group: review rules before commit rules, then the best supported first. */
export function byStrength(a: Convention, b: Convention): number {
  if (a.kind !== b.kind) return a.kind === "review" ? -1 : 1;
  return share(b) - share(a) || b.support - a.support || a.rule.localeCompare(b.rule);
}
