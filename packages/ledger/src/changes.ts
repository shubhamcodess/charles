import { canSee, type Artifact, type Instant, type Viewer } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";

/**
 * Where the work went, over time: counts of commits, pull requests and tickets per repository, epic
 * or component, per week or month. Everything is counted from what was ingested; nothing is
 * summarised by a model. Commits and pull requests reach an epic or a component through the tickets
 * they reference, so work that names no ticket is counted under "(no ticket)".
 */

export type ChangeGrouping = "repo" | "epic" | "component";
export type ChangeBucketSize = "week" | "month";

export interface ChangeCounts {
  commits: number;
  prsOpened: number;
  prsMerged: number;
  ticketsCreated: number;
  ticketsResolved: number;
}

export interface ChangeBucket extends ChangeCounts {
  /** First day of the week (Monday) or month, YYYY-MM-DD. */
  start: string;
}

export interface ChangeItem {
  at: Instant;
  kind: "commit" | "pr-opened" | "pr-merged" | "ticket-created" | "ticket-resolved";
  artifactId: string;
  title: string;
  url?: string;
}

export interface ChangeGroup {
  key: string;
  total: ChangeCounts;
  buckets: ChangeBucket[];
  /** The most recent items in the window, newest first. */
  recent: ChangeItem[];
}

export interface ChangeTimeline {
  by: ChangeGrouping;
  bucket: ChangeBucketSize;
  from: string;
  to: string;
  groups: ChangeGroup[];
  /** Groups beyond `limit`, folded together. */
  others?: ChangeCounts & { groups: number };
}

export interface ChangeTimelineOptions {
  by?: ChangeGrouping;
  bucket?: ChangeBucketSize;
  /** Inclusive start, ISO date or instant. Default: 26 weeks or 12 months before `to`. */
  from?: string;
  /** Exclusive end. Default: now. */
  to?: string;
  /** Only these group keys (a repo name, an epic key, a component name). */
  only?: string[];
  /** Most groups returned, by total activity. Default 12. */
  limit?: number;
  /** Recent items kept per group. Default 5. */
  recent?: number;
  clock?: () => Instant;
  /** Central mode: count only what the viewer may read. */
  viewer?: Viewer;
}

export const NO_TICKET = "(no ticket)";
const NONE: Record<ChangeGrouping, string> = { repo: "(no repository)", epic: "(no epic)", component: "(no component)" };

const zero = (): ChangeCounts => ({ commits: 0, prsOpened: 0, prsMerged: 0, ticketsCreated: 0, ticketsResolved: 0 });
const FIELD: Record<ChangeItem["kind"], keyof ChangeCounts> = {
  commit: "commits",
  "pr-opened": "prsOpened",
  "pr-merged": "prsMerged",
  "ticket-created": "ticketsCreated",
  "ticket-resolved": "ticketsResolved",
};

/** Start of the week (Monday, UTC) or month holding `at`, as YYYY-MM-DD. */
export function bucketStart(at: string, size: ChangeBucketSize): string {
  const d = new Date(at);
  if (size === "month") return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
  const day = (d.getUTCDay() + 6) % 7;
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return m.toISOString().slice(0, 10);
}

function nextBucket(start: string, size: ChangeBucketSize): string {
  const d = new Date(`${start}T00:00:00Z`);
  if (size === "month") d.setUTCMonth(d.getUTCMonth() + 1);
  else d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

const strOf = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Dated events of one artifact. */
export function changeEvents(a: Artifact): ChangeItem[] {
  const base = { artifactId: a.id, title: a.title, ...(a.url ? { url: a.url } : {}) };
  const m = a.metadata ?? {};
  const out: ChangeItem[] = [];
  if (a.kind === "commit") {
    // Merge commits repeat work already counted by their parents.
    const parents = Array.isArray(m["parents"]) ? (m["parents"] as unknown[]).length : 1;
    if (a.createdAt && parents <= 1) out.push({ ...base, at: a.createdAt, kind: "commit" });
  } else if (a.kind === "pull-request") {
    if (a.createdAt) out.push({ ...base, at: a.createdAt, kind: "pr-opened" });
    const merged = strOf(m["mergedAt"]);
    if (merged) out.push({ ...base, at: merged, kind: "pr-merged" });
  } else if (a.kind === "issue") {
    if (a.createdAt) out.push({ ...base, at: a.createdAt, kind: "ticket-created" });
    const resolved = strOf(m["resolvedAt"]);
    if (resolved) out.push({ ...base, at: resolved, kind: "ticket-resolved" });
  }
  return out;
}

const ticketKeyOf = (a: Artifact): string | undefined => strOf(a.metadata?.["key"]) ?? (a.externalId.startsWith("issue:") ? a.externalId.slice(6) : undefined);

/** Epic and components of a ticket. An epic belongs to itself. */
function ticketGroups(a: Artifact, by: "epic" | "component"): string[] {
  const m = a.metadata ?? {};
  if (by === "component") return Array.isArray(m["components"]) ? (m["components"] as unknown[]).filter((x): x is string => typeof x === "string" && !!x) : [];
  const epic = strOf(m["epic"]) ?? (strOf(m["type"])?.toLowerCase() === "epic" ? ticketKeyOf(a) : undefined);
  return epic ? [epic] : [];
}

/** Tickets each commit or pull request references, by artifact id (artifact-level and segment-level links). */
async function ticketRefs(store: KnowledgeStore, projectId: string, work: Artifact[]): Promise<Map<string, Set<string>>> {
  const keyByEntity = new Map((await store.listEntities(projectId, ["ticket"])).map((e) => [e.id, e.key]));
  const refs = new Map<string, Set<string>>();
  const add = (artifactId: string, entityId: string) => {
    const key = keyByEntity.get(entityId);
    if (!key) return;
    let s = refs.get(artifactId);
    if (!s) refs.set(artifactId, (s = new Set()));
    s.add(key);
  };
  const ids = work.map((a) => a.id);
  for (let i = 0; i < ids.length; i += 500) {
    for (const l of await store.linksFrom(ids.slice(i, i + 500), ["REFERENCES_TICKET"])) if (!l.rejected) add(l.from, l.to);
  }
  const segOwner = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 200) {
    for (const s of await store.listSegments(projectId, { artifactIds: ids.slice(i, i + 200), limit: 100_000 })) segOwner.set(s.id, s.artifactId);
  }
  const segIds = [...segOwner.keys()];
  for (let i = 0; i < segIds.length; i += 500) {
    for (const l of await store.linksFrom(segIds.slice(i, i + 500), ["REFERENCES_TICKET"])) if (!l.rejected) add(segOwner.get(l.from)!, l.to);
  }
  return refs;
}

export async function changeTimeline(store: KnowledgeStore, projectId: string, opts: ChangeTimelineOptions = {}): Promise<ChangeTimeline> {
  const by = opts.by ?? "repo";
  const size = opts.bucket ?? "week";
  const to = new Date(opts.to ?? (opts.clock ?? (() => new Date().toISOString()))()).toISOString();
  const fromDate = new Date(to);
  if (size === "month") fromDate.setUTCMonth(fromDate.getUTCMonth() - 12);
  else fromDate.setUTCDate(fromDate.getUTCDate() - 26 * 7);
  const from = new Date(opts.from ?? fromDate.toISOString()).toISOString();
  const inWindow = (at: string) => at >= from && at < to;

  const artifacts = (await store.listArtifacts(projectId, { kinds: ["commit", "pull-request", "issue"] })).filter((a) => canSee(a.acl, opts.viewer));
  const issues = artifacts.filter((a) => a.kind === "issue");
  const work = artifacts.filter((a) => a.kind !== "issue" && changeEvents(a).some((e) => inWindow(e.at)));
  const byKey = new Map<string, Artifact>();
  for (const i of issues) {
    const k = ticketKeyOf(i);
    if (k) byKey.set(k, i);
  }
  const refs = by === "repo" ? new Map<string, Set<string>>() : await ticketRefs(store, projectId, work);

  const groupsOf = (a: Artifact): string[] => {
    if (by === "repo") return [a.repo ?? NONE.repo];
    if (a.kind === "issue") {
      const g = ticketGroups(a, by);
      return g.length ? g : [NONE[by]];
    }
    const keys = refs.get(a.id);
    if (!keys?.size) return [NO_TICKET];
    const g = new Set<string>();
    for (const k of keys) {
      const t = byKey.get(k);
      for (const x of t ? ticketGroups(t, by) : []) g.add(x);
    }
    return g.size ? [...g] : [NONE[by]];
  };

  const groups = new Map<string, { total: ChangeCounts; buckets: Map<string, ChangeCounts>; items: ChangeItem[] }>();
  const sources = by === "repo" ? artifacts.filter((a) => a.kind !== "issue") : [...work, ...issues];
  for (const a of sources) {
    const events = changeEvents(a).filter((e) => inWindow(e.at));
    if (!events.length) continue;
    for (const key of groupsOf(a)) {
      if (opts.only?.length && !opts.only.includes(key)) continue;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { total: zero(), buckets: new Map(), items: [] }));
      for (const e of events) {
        const f = FIELD[e.kind];
        g.total[f]++;
        const b = bucketStart(e.at, size);
        let c = g.buckets.get(b);
        if (!c) g.buckets.set(b, (c = zero()));
        c[f]++;
        g.items.push(e);
      }
    }
  }

  // Every group gets every bucket in the window, so series line up.
  const starts: string[] = [];
  const last = bucketStart(new Date(Date.parse(to) - 1).toISOString(), size);
  for (let b = bucketStart(from, size); b <= last; b = nextBucket(b, size)) starts.push(b);
  const activity = (c: ChangeCounts) => c.commits + c.prsOpened + c.prsMerged + c.ticketsCreated + c.ticketsResolved;
  const sorted = [...groups.entries()].sort((x, y) => activity(y[1].total) - activity(x[1].total) || x[0].localeCompare(y[0]));
  const limit = opts.limit ?? 12;
  const keep = opts.recent ?? 5;
  const out: ChangeGroup[] = sorted.slice(0, limit).map(([key, g]) => ({
    key,
    total: g.total,
    buckets: starts.map((start) => ({ start, ...(g.buckets.get(start) ?? zero()) })),
    recent: g.items.sort((x, y) => y.at.localeCompare(x.at)).slice(0, keep),
  }));
  const rest = sorted.slice(limit);
  const others = rest.length
    ? rest.reduce((acc, [, g]) => {
        for (const k of Object.keys(FIELD).map((x) => FIELD[x as ChangeItem["kind"]])) acc[k] += g.total[k];
        return acc;
      }, { ...zero(), groups: rest.length })
    : undefined;
  return { by, bucket: size, from, to, groups: out, ...(others ? { others } : {}) };
}

/** Plain-text rendering for the CLI and the MCP tool: one line per group, then a sparkline of activity. */
export function formatChangeTimeline(t: ChangeTimeline): string {
  const bars = "▁▂▃▄▅▆▇█";
  const lines = [`Changes by ${t.by}, per ${t.bucket}, ${t.from.slice(0, 10)} to ${t.to.slice(0, 10)}`];
  if (!t.groups.length) return `${lines[0]}\n(no commits, pull requests or tickets in this window)`;
  for (const g of t.groups) {
    const series = g.buckets.map((b) => b.commits + b.prsMerged + b.ticketsResolved);
    const max = Math.max(1, ...series);
    const spark = series.map((v) => (v ? bars[Math.min(7, Math.round((v / max) * 7))] : "·")).join("");
    const c = g.total;
    lines.push(`- ${g.key}: ${c.commits} commits, ${c.prsMerged}/${c.prsOpened} PRs merged/opened, ${c.ticketsResolved}/${c.ticketsCreated} tickets resolved/created  ${spark}`);
    for (const r of g.recent.slice(0, 3)) lines.push(`    ${r.at.slice(0, 10)} ${r.kind} ${r.title}${r.url ? ` ${r.url}` : ""}`);
  }
  if (t.others) lines.push(`- ${t.others.groups} more groups: ${t.others.commits} commits, ${t.others.prsMerged} PRs merged, ${t.others.ticketsResolved} tickets resolved`);
  return lines.join("\n");
}
