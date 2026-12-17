import type { Convention } from "../lib/conventions";
import type { CodeMention } from "../lib/code";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api, ApiError, projectHeader, unwrap, type Health, type Job, type JobState, type KnowledgeOverview, type Organization, type Paged, type Project, type WhoAmI } from "./client";
import type { AccessRoute, SecretKind, SourceKind, SourceRecord } from "../lib/sources";
import { askBody, type AskFilter, type Locator } from "../lib/evidence";
import { useSession } from "./session";

/** Organizations the signed-in caller can switch between: all of them for the operator, the key's own for a key. */
export function useOrganizations() {
  const s = useSession();
  return useQuery({
    queryKey: ["orgs", s.kind],
    queryFn: async (): Promise<Organization[]> =>
      s.kind === "operator"
        ? unwrap<Organization[]>(api.GET("/api/v1/admin/organizations"))
        : [{ id: s.who.project.organizationId, name: s.who.project.organizationName }],
  });
}

export function useProjects(organizationId?: string) {
  const s = useSession();
  return useQuery({
    queryKey: ["projects", s.kind, organizationId],
    enabled: !!organizationId,
    queryFn: async (): Promise<Project[]> =>
      s.kind === "operator"
        ? unwrap<Project[]>(api.GET("/api/v1/admin/projects", { params: { query: { org: organizationId! } } }))
        : s.who.project.organizationId === organizationId
          ? [{ id: s.who.project.id, name: s.who.project.name, organizationId: s.who.project.organizationId, ...(s.who.project.description ? { description: s.who.project.description } : {}) }]
          : [],
  });
}

/** The project as the caller sees it, with its code-graph pairing. */
export const useWhoami = (projectId?: string) =>
  useQuery({
    queryKey: ["whoami", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<WhoAmI>(api.GET("/api/v1/whoami", { params: projectHeader(projectId!) })),
  });

export const useHealth = () =>
  useQuery({
    queryKey: ["health"],
    refetchInterval: 15_000,
    retry: false,
    queryFn: async (): Promise<Health> => {
      const r = await fetch("/healthz");
      if (!r.ok) throw new ApiError(r.status, `${r.status} ${r.statusText}`, "/healthz");
      return (await r.json()) as Health;
    },
  });

export const useOverview = (projectId?: string) =>
  useQuery({
    queryKey: ["overview", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<KnowledgeOverview>(api.GET("/api/v1/overview", { params: projectHeader(projectId!) })),
  });

export const useJobs = (projectId?: string, limit = 8) =>
  useQuery({
    queryKey: ["jobs", projectId, limit],
    enabled: !!projectId,
    refetchInterval: (q) => ((q.state.data as Paged<Job> | undefined)?.items.some((j) => j.state === "queued" || j.state === "running") ? 3_000 : false),
    queryFn: () => unwrap<Paged<Job>>(api.GET("/api/v1/jobs", { params: { ...projectHeader(projectId!), query: { limit } } })),
  });

// ---- operator: organizations, projects, keys, pairing, server (part 6d) ----------------------------

export interface ServerInfo { mode: "local" | "central"; snapshots: boolean; codeGraphTest: boolean; localPaths: boolean; publicUrl?: string }
export interface ProjectDetail extends Project {
  counts: { sources: number; keys: number; credentials: number; segments: number; decisions: number };
  jobs: Record<string, number>;
}
export interface ApiKeyRecord { id: string; projectId: string; name: string; prefix: string; scopes: Array<"read" | "write" | "admin">; principals?: string[]; createdAt: string; lastUsedAt?: string; revoked?: boolean }

/** Operator only: what the server offers (mode, snapshots, connection test, public address). */
export const useServerInfo = () => {
  const s = useSession();
  return useQuery({
    queryKey: ["server"],
    enabled: s.kind === "operator",
    staleTime: 5 * 60_000,
    queryFn: () => unwrap<ServerInfo>(api.GET("/api/v1/admin/server")),
  });
};

/** Operator only: every project, for counts per organization. */
export const useAllProjects = (enabled = true) =>
  useQuery({ queryKey: ["projects", "operator", "all"], enabled, queryFn: () => unwrap<Project[]>(api.GET("/api/v1/admin/projects")) });

export const useProjectDetail = (id?: string, enabled = true) =>
  useQuery({
    queryKey: ["project", id],
    enabled: !!id && enabled,
    queryFn: () => unwrap<ProjectDetail>(api.GET("/api/v1/admin/projects/{id}", { params: { path: { id: id! } } })),
  });

export const useKeys = (projectId?: string) =>
  useQuery({
    queryKey: ["keys", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<ApiKeyRecord[]>(api.GET("/api/v1/admin/projects/{id}/keys", { params: { path: { id: projectId! } } })),
  });

// ---- sources and credentials (part 6e) -------------------------------------------------------------

export interface IngestStatus {
  sources: Array<{ id: string; partialFields: string[]; lastSyncAt: string | null; lastError: string | null; cursor: string | null }>;
  jobs: Array<{ id: string; kind: string; state: string; attempts: number; sourceId?: string; createdAt: string; startedAt?: string; finishedAt?: string; error?: string }>;
}
export interface CredentialRecord {
  id: string;
  kind: SecretKind;
  label: string;
  createdAt: string;
  usedBy: Array<{ type: "source" | "code-graph"; id: string; name: string }>;
}
export type SignInState =
  | { state: "none" }
  | { state: "pending"; at?: string; authorizationUrl?: string; expiresAt?: string }
  | { state: "signed-in"; at: string; tools: string[] }
  | { state: "failed"; at: string; error: string };

export const useSources = (projectId?: string) =>
  useQuery({
    queryKey: ["sources", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<SourceRecord[]>(api.GET("/api/v1/sources", { params: projectHeader(projectId!) })),
  });

/** Queued and running syncs, polled while any is open, so the sources list shows when one ends. */
export const useIngestStatus = (projectId?: string) =>
  useQuery({
    queryKey: ["status", projectId],
    enabled: !!projectId,
    refetchInterval: (q) => ((q.state.data as IngestStatus | undefined)?.jobs.some((j) => j.state === "queued" || j.state === "running") ? 2_000 : 15_000),
    queryFn: () => unwrap<IngestStatus>(api.GET("/api/v1/status", { params: projectHeader(projectId!) })),
  });

export const useCredentials = (projectId?: string) =>
  useQuery({
    queryKey: ["credentials", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<CredentialRecord[]>(api.GET("/api/v1/admin/projects/{id}/credentials", { params: { path: { id: projectId! } } })),
  });

/** What the caller may do in this project: the operator does everything; a key by its scopes. */
export function useCan(projectId?: string) {
  const s = useSession();
  const scopes = s.kind === "operator" ? ["admin"] : s.who.projectId === projectId || s.who.project.id === projectId ? s.who.scopes : [];
  return { admin: scopes.includes("admin"), write: scopes.includes("admin") || scopes.includes("write") };
}

// ---- ingestion status, jobs and artifacts (part 6f) -------------------------------------------------

export interface JobList extends Paged<Job> { counts: Record<JobState, number> }
export interface SourceStatus {
  source: {
    id: string; name: string; kind: SourceKind; route: AccessRoute; schedule: string; createdAt: string; lastSyncAt?: string; lastError?: string; partialFields: string[]; hasCredential: boolean;
    lastInventoryAt?: string; hasCheckpoint?: boolean; scopeMode?: string;
    lastRun?: { documents: number; unchanged: number; requests: number; partialFields: string[]; completedAt: string };
  };
  counts?: { artifacts: number; segments: number };
  kinds?: Record<string, number>;
  modalities?: Record<string, number>;
  syncs: Record<JobState, number>;
  media: Record<JobState, number>;
  syncing?: Job;
}
export interface ArtifactRow { id: string; sourceId: string; kind: string; title: string; url?: string; repo?: string; version: number; status: string; authority: number; updatedAt: string; media: boolean }

const open = (c?: Partial<Record<JobState, number>>) => (c?.queued ?? 0) + (c?.running ?? 0) > 0;

/** Jobs under a filter; polled every 2 s while any job under it is queued or running. */
export const useJobList = (projectId: string | undefined, query: Record<string, string | number>) =>
  useQuery({
    queryKey: ["jobs", projectId, "list", query],
    enabled: !!projectId,
    placeholderData: (prev) => prev,
    refetchInterval: (q) => (open((q.state.data as JobList | undefined)?.counts) ? 2_000 : 15_000),
    queryFn: () => unwrap<JobList>(api.GET("/api/v1/jobs", { params: { ...projectHeader(projectId!), query } } as never)),
  });

export const useJob = (projectId: string | undefined, id: string | undefined) =>
  useQuery({
    queryKey: ["jobs", projectId, "one", id],
    enabled: !!projectId && !!id,
    refetchInterval: (q) => {
      const st = (q.state.data as Job | undefined)?.state;
      return st === "queued" || st === "running" ? 2_000 : false;
    },
    queryFn: () => unwrap<Job>(api.GET("/api/v1/jobs/{id}", { params: { ...projectHeader(projectId!), path: { id: id! } } } as never)),
  });

export const useSourceStatus = (projectId?: string, sourceId?: string) =>
  useQuery({
    queryKey: ["source-status", projectId, sourceId],
    enabled: !!projectId && !!sourceId,
    refetchInterval: (q) => {
      const d = q.state.data as SourceStatus | undefined;
      return d && (d.syncing || open(d.media) || open(d.syncs)) ? 2_000 : 15_000;
    },
    queryFn: () => unwrap<SourceStatus>(api.GET("/api/v1/sources/{id}/status", { params: { ...projectHeader(projectId!), path: { id: sourceId! } } } as never)),
  });

export const useSourceHistory = (projectId?: string, sourceId?: string, limit = 10) =>
  useQuery({
    queryKey: ["jobs", projectId, "history", sourceId, limit],
    enabled: !!projectId && !!sourceId,
    refetchInterval: (q) => ((q.state.data as { syncs: Paged<Job> } | undefined)?.syncs.items.some((j) => j.state === "queued" || j.state === "running") ? 2_000 : 15_000),
    queryFn: () => unwrap<{ syncs: Paged<Job> }>(api.GET("/api/v1/sources/{id}/history", { params: { ...projectHeader(projectId!), path: { id: sourceId! }, query: { limit } } } as never)),
  });

export const useArtifacts = (projectId: string | undefined, query: Record<string, string | number>) =>
  useQuery({
    queryKey: ["artifacts", projectId, query],
    enabled: !!projectId,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<Paged<ArtifactRow>>(api.GET("/api/v1/artifacts", { params: { ...projectHeader(projectId!), query } } as never)),
  });

// ---- ask, search and the reader (part 6g) -----------------------------------------------------------

export interface EvidenceItem {
  segmentId: string;
  artifactId: string;
  title: string;
  kind: string;
  url?: string;
  repo?: string;
  locator: Locator;
  citation: string;
  text: string;
  validFrom: string;
  updatedAt?: string;
  authority: number;
  status: string;
  verification: string;
  needsVerification: boolean;
  missingSymbols?: string[];
  code?: CodeMention[];
  why: string[];
  score: number;
  features: Record<string, number>;
  context?: { after?: string };
}

export interface EvidencePack {
  retrieval?: "local" | "live" | "unavailable";
  coverage?: { partialFields: string[]; attempts: number };
  elapsedMs?: number;
  queryId: string;
  status: "ok" | "insufficient";
  items: EvidenceItem[];
  tried: string[];
  suggestions: string[];
  usedTokens: number;
  budgetTokens: number;
  truncated: boolean;
  query: { intent: string; anchors: string[]; history: boolean; asOf?: string };
}

export interface SearchPage { queryId: string; items: EvidenceItem[]; nextOffset?: number }

export interface ReaderSegment {
  id: string;
  ordinal: number;
  text: string;
  locator: Locator;
  status: string;
  verification: string;
  validFrom: string;
  validTo?: string;
  tokenCount: number;
  modality: string;
  media: boolean;
}

export interface ReaderPage {
  artifact: { id: string; kind: string; title: string; url?: string; repo?: string; updatedAt?: string; status: string; authority: number; version: number; media: boolean };
  segments: ReaderSegment[];
  total: number;
  offset: number;
  nextOffset?: number;
}

export interface MediaLink { url: string; expiresAt: string; contentType: string; timeStart?: number }

/** One evidence pack per filter; asked again only when the filter changes. */
export const useAsk = (projectId: string | undefined, f: AskFilter) =>
  useQuery({
    queryKey: ["ask", projectId, askBody(f)],
    enabled: !!projectId && f.mode === "ask" && !!f.q.trim(),
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const start = performance.now();
      const result = await unwrap<EvidencePack>(api.POST("/api/v1/ask", { params: projectHeader(projectId!), body: askBody(f) } as never));
      return { ...result, elapsedMs: Math.round(performance.now() - start) };
    },
  });

export const useSearch = (projectId: string | undefined, f: AskFilter) =>
  useQuery({
    queryKey: ["search", projectId, JSON.stringify(askBody({ ...f, offset: 0 })), f.offset],
    enabled: !!projectId && f.mode === "search" && !!f.q.trim(),
    placeholderData: (prior, previous) => previous && previous.queryKey[1] === projectId && previous.queryKey[2] === JSON.stringify(askBody({ ...f, offset: 0 })) ? prior : undefined,
    staleTime: 60_000,
    retry: false,
    queryFn: () => unwrap<SearchPage>(api.POST("/api/v1/search", { params: projectHeader(projectId!), body: askBody(f) } as never)),
  });

/** A page of an artifact: from a segment (its neighbour first), from an offset, with or without history. */
export const useReader = (projectId: string | undefined, id: string | undefined, o: { offset?: number; history: boolean }) =>
  useQuery({
    queryKey: ["reader", projectId, id, o],
    enabled: !!projectId && !!id,
    queryFn: () =>
      unwrap<ReaderPage>(api.GET("/api/v1/artifacts/{id}", {
        params: { ...projectHeader(projectId!), path: { id: id! }, query: { ...(o.offset !== undefined ? { offset: o.offset } : {}), ...(o.history ? { history: true } : {}) } },
      } as never)),
  });

/** A signed link a browser's img, audio or video can load; renewed well before its hour runs out. */
export const useMediaLink = (projectId: string | undefined, id: string | undefined) =>
  useQuery({
    queryKey: ["media-link", projectId, id],
    enabled: !!projectId && !!id,
    staleTime: 45 * 60_000,
    retry: false,
    queryFn: () => unwrap<MediaLink>(api.POST("/api/v1/blobs/{id}/link", { params: { ...projectHeader(projectId!), path: { id: id! } } } as never)),
  });

// ---- Decisions and history (6h) ----

export interface DecisionTimelineEntry {
  at: string;
  type: "passage" | "recorded";
  id: string;
  artifactId?: string;
  kind: string;
  title: string;
  citation?: string;
  url?: string;
  text: string;
  authority: number;
  authors: string[];
  decisionWording: boolean;
  replacedAt?: string;
  status?: string;
  supersededBy?: string;
  supersedes?: string[];
  relevance: number;
}
export interface DecisionTimeline { query: string; entries: DecisionTimelineEntry[] }
export interface RecordedDecision {
  id: string;
  statement: string;
  rationale?: string;
  scope: string[];
  status: "accepted" | "proposed" | "superseded" | "rejected" | string;
  decidedAt: string;
  deciders: string[];
  alternatives?: string[];
  origin: string;
  evidence: string[];
  author?: string;
  supersededBy?: string;
  supersedes?: string[];
}
export interface RecordedList { items: RecordedDecision[]; total: number; scopes: Array<{ name: string; count: number }> }
export interface HistoryEntry { at: string; type: "artifact" | "decision"; id: string; kind: string; title: string; url?: string; status?: string; via: string[] }
export interface HistoryTimeline { targets: string[]; entries: HistoryEntry[]; truncated: boolean }
export interface ChangeCounts { commits: number; prsOpened: number; prsMerged: number; ticketsCreated: number; ticketsResolved: number }
export interface ChangeGroup { key: string; total: ChangeCounts; buckets: Array<ChangeCounts & { start: string }>; recent: Array<{ at: string; kind: string; artifactId: string; title: string; url?: string }> }
export interface ChangeTimelineData { by: string; bucket: string; from: string; to: string; groups: ChangeGroup[]; others?: ChangeCounts & { groups: number } }

const q = (o: Record<string, string | number | undefined>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")) as Record<string, string>;

export const useRecordedDecisions = (projectId: string | undefined, f: { scope?: string; asOf?: string }) =>
  useQuery({
    queryKey: ["decisions", "recorded", projectId, f],
    enabled: !!projectId,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<RecordedList>(api.GET("/api/v1/decisions/recorded", { params: { ...projectHeader(projectId!), query: q({ scope: f.scope, asOf: f.asOf }) } } as never)),
  });

export const useDecisionTimeline = (projectId: string | undefined, f: { query?: string; scope?: string; asOf?: string }) =>
  useQuery({
    queryKey: ["decisions", "timeline", projectId, f],
    enabled: !!projectId && !!(f.query?.trim() || f.scope),
    staleTime: 30_000,
    retry: false,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<DecisionTimeline>(api.GET("/api/v1/decisions", { params: { ...projectHeader(projectId!), query: q({ query: f.query?.trim(), scope: f.scope, asOf: f.asOf, limit: 30 }) } } as never)),
  });

export const useHistory = (projectId: string | undefined, f: { name?: string; symbolKey?: string; asOf?: string }) =>
  useQuery({
    queryKey: ["history", projectId, f],
    enabled: !!projectId && !!(f.name?.trim() || f.symbolKey),
    retry: false,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<HistoryTimeline>(api.GET("/api/v1/history", { params: { ...projectHeader(projectId!), query: q({ name: f.name?.trim(), symbolKey: f.symbolKey, asOf: f.asOf, limit: 60 }) } } as never)),
  });

export const useChanges = (projectId: string | undefined, f: { by: string; bucket: string }) =>
  useQuery({
    queryKey: ["changes", projectId, f],
    enabled: !!projectId,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<ChangeTimelineData>(api.GET("/api/v1/changes", { params: { ...projectHeader(projectId!), query: q({ by: f.by, bucket: f.bucket, limit: 12 }) } } as never)),
  });

// ---- Interview channel (6i) ----

export interface ChannelEntry {
  id: string;
  at: string;
  author: string;
  kind: "note" | "decision" | "recording" | "answer";
  title: string;
  text: string;
  moments: Array<{ segmentId: string; start: number; end: number; text: string }>;
  playable: boolean;
  attachments: Array<{ id: string; title: string; fileName?: string }>;
  links: Array<{ url: string; artifactId?: string; title?: string }>;
  decision?: { id: string; statement: string; status: string; scope: string[] };
  answers?: { id: string; question: string };
}
export interface ChannelPage { entries: ChannelEntry[]; more: boolean }
export interface ChannelQuestion { id: string; kind: "confirm-decision" | "gap"; text: string; targets: string[]; askedAt: string }

/** The conversation, a page at a time from the newest; earlier pages load on request. */
export const useChannel = (projectId: string | undefined) =>
  useInfiniteQuery({
    queryKey: ["channel", projectId],
    enabled: !!projectId,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ChannelPage) => (last.more ? last.entries[last.entries.length - 1]?.at : undefined),
    queryFn: ({ pageParam }) =>
      unwrap<ChannelPage>(api.GET("/api/v1/channel/posts", { params: { ...projectHeader(projectId!), query: { limit: 20, ...(pageParam ? { before: pageParam } : {}) } } } as never)),
  });

export const useChannelQuestions = (projectId: string | undefined) =>
  useQuery({
    queryKey: ["channel-questions", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<ChannelQuestion[]>(api.GET("/api/v1/channel/questions", { params: { ...projectHeader(projectId!), query: { limit: 20 } } } as never)),
  });

// ---- Verification, feedback and ranking (6j) ----

export type VerificationStateName = "drifted" | "verified" | "unverifiable";
export type VerdictName = "supported" | "contradicted" | "insufficient";
export interface VerdictInfo { verdict: VerdictName; method: "code-graph" | "model" | "agent" | "human"; at: string; commit?: string; evidence?: string }
export interface CheckedClaim extends Partial<VerdictInfo> { id: string; subject: string; predicate: string; object?: string; text: string; code?: CodeMention[] }
export interface CheckedPassage {
  segmentId: string;
  artifactId: string;
  title: string;
  kind: string;
  repo?: string;
  headingPath: string[];
  text: string;
  writtenAt: string;
  state: VerificationStateName | "unverified";
  commit?: string;
  verdict?: VerdictInfo;
  claims: CheckedClaim[];
}
export interface VerificationList extends Paged<CheckedPassage> { counts: Record<VerificationStateName, number>; state: VerificationStateName }

export const useVerification = (projectId: string | undefined, state: VerificationStateName, offset: number) =>
  useQuery({
    queryKey: ["verification", projectId, state, offset],
    enabled: !!projectId,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<VerificationList>(api.GET("/api/v1/verification", { params: { ...projectHeader(projectId!), query: { state, limit: 20, offset } } } as never)),
  });

/** One checked passage by its full id, whatever its state, for its own page; undefined when this key can't see it. */
export const useVerificationItem = (projectId: string | undefined, segmentId: string | undefined) =>
  useQuery({
    queryKey: ["verification", projectId, "one", segmentId],
    enabled: !!projectId && !!segmentId,
    queryFn: async () =>
      (await unwrap<VerificationList>(api.GET("/api/v1/verification", { params: { ...projectHeader(projectId!), query: { segment: segmentId!, limit: 1 } } } as never))).items[0] ?? null,
  });

export interface RankWeights { rerank: number; fusion: number; freshness: number; authority: number; proximity: number; popularity: number; verified: number; statusPenalty: number }
export interface RankState { learned: boolean; weights: RankWeights; defaults: RankWeights; appliedAt?: string; pairs?: number; queries?: number; heldOut?: { pairs: number; before: number; after: number } }
export interface LearnReport {
  queries: number;
  pairs: number;
  heldOut: { pairs: number; before: number; after: number };
  current: RankWeights;
  proposed: RankWeights;
  recommended: boolean;
  reason: string;
}
export interface LoggedQuery { id: string; tool: string; query: string; at: string; resultIds: string[]; helpful: string[]; unhelpful: string[] }

export const useRank = (projectId: string | undefined) =>
  useQuery({
    queryKey: ["rank", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<RankState>(api.GET("/api/v1/rank", { params: projectHeader(projectId!) } as never)),
  });

export const useQueryLog = (projectId: string | undefined, offset: number, enabled = true) =>
  useQuery({
    queryKey: ["query-log", projectId, offset],
    enabled: !!projectId && enabled,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<Paged<LoggedQuery>>(api.GET("/api/v1/queries", { params: { ...projectHeader(projectId!), query: { limit: 25, offset } } } as never)),
  });

// ---- Code view (6k) ----

export interface CodeView extends EvidencePack { target?: CodeMention; related: CodeMention[]; relatedTotal: number }
export interface CodeTarget { key?: string; nodeId?: string; repo?: string; path?: string }

export const useCodeView = (projectId: string | undefined, t: CodeTarget, history: boolean) =>
  useQuery({
    queryKey: ["code", projectId, t, history],
    enabled: !!projectId && !!(t.key || t.nodeId || t.path),
    retry: false,
    queryFn: () => unwrap<CodeView>(api.GET("/api/v1/code", { params: { ...projectHeader(projectId!), query: q({ ...t, history: history ? "true" : undefined }) } } as never)),
  });

export interface CodeSymbolPage { items: CodeMention[]; total: number; limit: number; offset: number; repos: string[] }

export const useCodeSymbols = (projectId: string | undefined, f: { q: string; repo?: string; kind?: string; offset: number }) =>
  useQuery({
    queryKey: ["code-symbols", projectId, f],
    enabled: !!projectId,
    placeholderData: (prev) => prev,
    queryFn: () => unwrap<CodeSymbolPage>(api.GET("/api/v1/code/symbols", { params: { ...projectHeader(projectId!), query: q({ q: f.q.trim() || undefined, repo: f.repo, kind: f.kind, limit: 30, offset: f.offset || undefined }) } } as never)),
  });

// ---- Conventions (6l) ----

export const useConventions = (projectId: string | undefined) =>
  useQuery({
    queryKey: ["conventions", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<Convention[]>(api.GET("/api/v1/conventions", { params: projectHeader(projectId!) } as never)),
  });
