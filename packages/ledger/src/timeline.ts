import { canSee, type Artifact, type Decision, type Instant, type Viewer } from "@kg/core";
import { VisibilityCheck } from "./access.js";
import type { KnowledgeStore } from "@kg/store";
import { loadLexicon } from "@kg/linking";
import { entityIdFor } from "@kg/pipeline";
import type { Ranker } from "@kg/ranking";

export interface HistoryTarget {
  nodeId?: string;
  symbolKey?: string;
  repo?: string;
  path?: string;
  /** A ticket key, service, class or any name the lexicon knows. */
  name?: string;
}

export interface TimelineEntry {
  at: Instant;
  type: "artifact" | "decision";
  id: string;
  kind: string;
  title: string;
  url?: string;
  status?: string;
  /** How the entry is connected to the target. */
  via: string[];
}

export interface Timeline {
  targets: string[];
  entries: TimelineEntry[];
  truncated: boolean;
}

const TYPES = ["MENTIONS", "CHANGES", "REVIEWS", "REFERENCES_TICKET", "DESCRIBES", "AFFECTS"] as const;
const VERB: Record<string, string> = { MENTIONS: "mentions", CHANGES: "changes", REVIEWS: "reviews", REFERENCES_TICKET: "references", DESCRIBES: "describes", AFFECTS: "decision about" };

/** Dated timeline of commits, PRs, tickets, pages and decisions connected to code, a ticket or a name. */
export async function history(store: KnowledgeStore, ranker: Ranker, projectId: string, t: HistoryTarget, opts: { limit?: number; asOf?: Instant; viewer?: Viewer } = {}): Promise<Timeline> {
  const vis = new VisibilityCheck(store, opts.viewer);
  const targets = new Map<string, string>();
  if (t.nodeId || t.symbolKey || t.path) {
    for (const r of await ranker.resolveCode(projectId, t)) targets.set(r.id, r.fqn.split(".").pop() + (r.kind === "method" ? `.${r.symbolKey.split("::")[3]?.replace(/\(.*$/, "") ?? ""}` : ""));
  }
  if (t.name) {
    const key = t.name.trim();
    if (/^[A-Z][A-Z0-9]+-\d+$/.test(key)) {
      targets.set(entityIdFor(projectId, "ticket", key), key);
      for (const ticket of await store.listEntities(projectId, ["ticket"])) {
        if (ticket.key === key && ticket.siteId) targets.set(ticket.id, key);
      }
    }
    for (const m of (await loadLexicon(store, projectId)).match(key)) for (const e of m.entries) targets.set(e.targetId, e.term);
  }
  if (!targets.size) return { targets: [], entries: [], truncated: false };

  const links = (await store.linksTo([...targets.keys()], [...TYPES])).filter((l) => !l.rejected);
  const via = new Map<string, Set<string>>();
  const note = (id: string, v: string) => (via.get(id) ?? via.set(id, new Set()).get(id)!).add(v);
  const segIds = links.filter((l) => l.from.startsWith("seg_")).map((l) => l.from);
  const segArtifact = new Map((await store.getSegments(segIds)).map((s) => [s.id, s.artifactId]));
  const artifactIds = new Set<string>();
  const decisionIds = new Set<string>();
  for (const l of links) {
    const v = `${VERB[l.type] ?? l.type.toLowerCase()} ${targets.get(l.to) ?? ""}`.trim();
    const id = l.from.startsWith("seg_") ? segArtifact.get(l.from) : l.from;
    if (!id) continue;
    if (id.startsWith("dec_")) decisionIds.add(id);
    else artifactIds.add(id);
    note(id, v);
  }
  // A ticket also brings its issue (the artifact that DESCRIBES it is already linked above).
  const entries: TimelineEntry[] = [];
  for (const id of artifactIds) {
    const a: Artifact | undefined = await store.getArtifact(id);
    if (!a || a.status === "deleted" || !canSee(a, opts.viewer)) continue;
    const at = a.updatedAt ?? a.createdAt ?? a.recordedAt;
    if (opts.asOf && at > opts.asOf) continue;
    entries.push({ at, type: "artifact", id, kind: a.kind, title: a.title, ...(a.url ? { url: a.url } : {}), via: [...via.get(id)!] });
  }
  for (const id of decisionIds) {
    const d: Decision | undefined = await store.getDecision(id);
    if (!d || (opts.asOf && d.decidedAt > opts.asOf) || !(await vis.decision(d))) continue;
    entries.push({ at: d.decidedAt, type: "decision", id, kind: "decision", title: d.statement, status: d.status, via: [...via.get(id)!] });
  }
  entries.sort((a, b) => a.at.localeCompare(b.at));
  const limit = opts.limit ?? 50;
  return { targets: [...new Set(targets.values())], entries: entries.slice(-limit), truncated: entries.length > limit };
}
