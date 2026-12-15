import type { Job, JobState } from "../api/client";
import { jobKindLabel } from "./format";

export const JOB_STATES: JobState[] = ["queued", "running", "failed", "done", "cancelled"];
export const JOB_KINDS = ["sync-source", "embed", "media", "verify", "relink", "reembed", "conventions"] as const;

/** Heavy kinds run one at a time across the server (the resource governor, D-082). */
export const HEAVY_JOB_KINDS = new Set(["media", "reembed", "verify"]);

/** Filters for the jobs list, as they sit in the page address. */
export interface JobFilter {
  state?: JobState;
  kind?: string;
  source?: string;
  offset: number;
}

export const PAGE_SIZE = 25;

export function jobFilterFrom(params: URLSearchParams): JobFilter {
  const state = params.get("state");
  const kind = params.get("kind");
  const source = params.get("source");
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  return {
    ...(state && (JOB_STATES as string[]).includes(state) ? { state: state as JobState } : {}),
    ...(kind && (JOB_KINDS as readonly string[]).includes(kind) ? { kind } : {}),
    ...(source ? { source } : {}),
    offset,
  };
}

/** The address parameters for a filter; changing a filter goes back to the first page. */
export function jobFilterParams(f: Partial<JobFilter>): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.state) out.state = f.state;
  if (f.kind) out.kind = f.kind;
  if (f.source) out.source = f.source;
  if (f.offset) out.offset = String(f.offset);
  return out;
}

/** The query the jobs list sends for a filter. */
export function jobQuery(f: JobFilter, limit = PAGE_SIZE): Record<string, string | number> {
  return { limit, offset: f.offset, ...(f.state ? { state: f.state } : {}), ...(f.kind ? { kind: f.kind } : {}), ...(f.source ? { source: f.source } : {}) };
}

/** Priority in words: lower runs first. */
export function priorityLabel(p: number | undefined): string {
  if (p === undefined) return "";
  if (p <= 0) return "Started by hand";
  if (p <= 50) return "Scheduled";
  return "Backfill";
}

/** What a job works on, in words: the media file, else the source. */
export function jobSubject(j: Pick<Job, "payload">, sourceName?: (id: string) => string | undefined): string | undefined {
  if (j.payload.doc?.title) return j.payload.doc.title;
  const id = j.payload.sourceId;
  return id ? (sourceName?.(id) ?? id) : undefined;
}

/** The time that matters for a job's state: when it finished, started, or was queued. */
export const jobTime = (j: Pick<Job, "createdAt" | "startedAt" | "finishedAt">) => j.finishedAt ?? j.startedAt ?? j.createdAt;

/** How long a job ran or has been running, "1 min 20 s"; undefined before it starts. */
export function jobDuration(j: Pick<Job, "startedAt" | "finishedAt">, now = Date.now()): string | undefined {
  if (!j.startedAt) return undefined;
  const ms = (j.finishedAt ? Date.parse(j.finishedAt) : now) - Date.parse(j.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export const canCancel = (j: Pick<Job, "state">) => j.state === "queued";
export const canRetry = (j: Pick<Job, "state">) => j.state === "failed" || j.state === "cancelled";

/** A short line on why a queued job is waiting, if the job says. */
export function waitingText(j: Pick<Job, "state" | "notBefore" | "kind">, now = Date.now()): string | undefined {
  if (j.state !== "queued") return undefined;
  if (j.notBefore && Date.parse(j.notBefore) > now) return "waits before trying again";
  if (HEAVY_JOB_KINDS.has(j.kind)) return "runs when no other heavy job is running";
  return undefined;
}

export const jobTitle = (j: Pick<Job, "kind" | "payload">, sourceName?: (id: string) => string | undefined) => {
  const subject = jobSubject(j, sourceName);
  return subject ? `${jobKindLabel(j.kind)}: ${subject}` : jobKindLabel(j.kind);
};

/** Artifact kinds in words, singular and plural. */
const ARTIFACT_KIND_WORDS: Record<string, [string, string]> = {
  page: ["Page", "Pages"],
  issue: ["Issue", "Issues"],
  "pull-request": ["Pull request", "Pull requests"],
  "review-thread": ["Review thread", "Review threads"],
  commit: ["Commit", "Commits"],
  adr: ["Decision record", "Decision records"],
  document: ["Document", "Documents"],
  diagram: ["Diagram", "Diagrams"],
  image: ["Picture", "Pictures"],
  video: ["Recording", "Recordings"],
  audio: ["Audio recording", "Audio recordings"],
  note: ["Note", "Notes"],
  message: ["Message", "Messages"],
  "decision-record": ["Decision", "Decisions"],
  "symbol-card": ["Code card", "Code cards"],
};
export const ARTIFACT_KIND_LIST = Object.keys(ARTIFACT_KIND_WORDS);
export const artifactKindLabel = (k: string, plural = false) => {
  const words = ARTIFACT_KIND_WORDS[k];
  if (words) return words[plural ? 1 : 0];
  const plain = k.replace(/[-_]+/g, " ").trim();
  return plain ? plain[0].toUpperCase() + plain.slice(1) : k;
};

const MODALITY_WORDS: Record<string, string> = { text: "Text", code: "Code", table: "Tables", image: "Pictures", frame: "Video frames", transcript: "Transcripts" };
export const modalityLabel = (m: string) => MODALITY_WORDS[m] ?? m;

/** "1–25 of 230" for a page of a list. */
export function rangeText(offset: number, shown: number, total: number): string {
  if (total === 0) return "none";
  return `${(offset + 1).toLocaleString()}–${(offset + shown).toLocaleString()} of ${total.toLocaleString()}`;
}

/** Bars scaled to the largest value, sorted largest first. */
export function bars(counts: Record<string, number> | undefined): Array<{ key: string; n: number; share: number }> {
  const rows = Object.entries(counts ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const max = Math.max(1, ...rows.map(([, n]) => n));
  return rows.map(([key, n]) => ({ key, n, share: n / max }));
}

/** An http(s) address or nothing, so a stored value can never become a script link. */
export function safeHttpUrl(u: string | undefined): string | undefined {
  if (!u) return undefined;
  try {
    const p = new URL(u);
    return p.protocol === "http:" || p.protocol === "https:" ? p.href : undefined;
  } catch {
    return undefined;
  }
}
