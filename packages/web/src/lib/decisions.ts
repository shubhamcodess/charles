// What the decisions page works out from the API's answers, kept apart from React so it can be tested.
import type { ChangeCounts, DecisionTimelineEntry, RecordedDecision } from "../api/queries";

export type DecisionsTab = "decisions" | "history" | "changes";

export interface DecisionsFilter {
  tab: DecisionsTab;
  /** What the decision is about, in plain words. */
  q: string;
  scope?: string;
  /** YYYY-MM-DD; the page shows what was written up to that day. */
  asOf?: string;
  /** History: a ticket key, service, class, file or any name the project knows. */
  name: string;
  by: "repo" | "epic" | "component";
  bucket: "week" | "month";
}

const TABS: DecisionsTab[] = ["decisions", "history", "changes"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function decisionsFilterFrom(p: URLSearchParams): DecisionsFilter {
  const tab = p.get("tab") as DecisionsTab;
  const by = p.get("by");
  const asOf = p.get("asOf") ?? "";
  return {
    tab: TABS.includes(tab) ? tab : "decisions",
    q: p.get("q") ?? "",
    ...(p.get("scope") ? { scope: p.get("scope")! } : {}),
    ...(DAY.test(asOf) ? { asOf } : {}),
    name: p.get("name") ?? "",
    by: by === "epic" || by === "component" ? by : "repo",
    bucket: p.get("bucket") === "month" ? "month" : "week",
  };
}

export function decisionsFilterParams(f: DecisionsFilter): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.tab !== "decisions") out.tab = f.tab;
  if (f.q.trim()) out.q = f.q.trim();
  if (f.scope) out.scope = f.scope;
  if (f.asOf) out.asOf = f.asOf;
  if (f.name.trim()) out.name = f.name.trim();
  if (f.by !== "repo") out.by = f.by;
  if (f.bucket !== "week") out.bucket = f.bucket;
  return out;
}

/** The end of the chosen day, so what was written that day still counts. */
export const asOfInstant = (day?: string) => (day ? `${day}T23:59:59.999Z` : undefined);

/** Was this passage or decision already replaced on the chosen day (or today, with no day)? */
export function replacedBy(e: DecisionTimelineEntry, asOf?: string): string | undefined {
  const end = asOfInstant(asOf);
  if (e.replacedAt && (!end || e.replacedAt <= end)) return e.replacedAt;
  if (e.type === "recorded" && e.status === "superseded") return e.supersededBy ? "replaced" : undefined;
  return undefined;
}

/**
 * A recorded entry as it stood on the chosen day. The timeline reports each recorded decision's
 * status today; the recorded list, asked for the same day, knows which replacements had been made by
 * then, so a decision replaced only later still shows as holding.
 */
export function asOfEntry(e: DecisionTimelineEntry, known?: ReadonlyMap<string, Pick<RecordedDecision, "status" | "supersededBy">>): DecisionTimelineEntry {
  if (e.type !== "recorded" || !known) return e;
  const cur = known.get(e.id);
  return cur ? { ...e, status: cur.status, supersededBy: cur.supersededBy } : e;
}

export const DECISION_STATUS: Record<string, { label: string; tone?: "ok" | "warn" | "bad" | "info" }> = {
  accepted: { label: "Holds", tone: "ok" },
  proposed: { label: "Proposed", tone: "info" },
  superseded: { label: "Replaced" },
  rejected: { label: "Rejected", tone: "bad" },
};
export const decisionStatus = (s?: string) => DECISION_STATUS[s ?? ""] ?? { label: s ?? "Unknown" };

/** Names typed into one box, split on commas or new lines, trimmed and without repeats. */
export function splitNames(v: string): string[] {
  return [...new Set(v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean))];
}

/** Short names for a recorded decision, used where it is chosen as the one a new decision replaces. */
export function decisionLabel(d: RecordedDecision, max = 80): string {
  const s = d.statement.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export const CHANGE_SERIES: Array<{ key: keyof ChangeCounts; label: string }> = [
  { key: "commits", label: "Commits" },
  { key: "prsMerged", label: "Pull requests merged" },
  { key: "ticketsResolved", label: "Tickets resolved" },
  { key: "prsOpened", label: "Pull requests opened" },
  { key: "ticketsCreated", label: "Tickets created" },
];

export const changeTotal = (c: ChangeCounts) => c.commits + c.prsMerged + c.prsOpened + c.ticketsCreated + c.ticketsResolved;

/** Bar heights from 0 to 1 against the busiest bucket of every group shown, so groups compare. */
export function barHeights(buckets: ChangeCounts[][]): number[][] {
  const max = Math.max(1, ...buckets.flat().map(changeTotal));
  return buckets.map((g) => g.map((b) => changeTotal(b) / max));
}
