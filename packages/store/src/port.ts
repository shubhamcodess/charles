import type {
  ApiKey,
  Artifact,
  ArtifactKind,
  Claim,
  CodeRef,
  Convention,
  ConventionReview,
  Credential,
  Decision,
  DecisionStatus,
  Entity,
  Instant,
  JobRetryPolicy,
  Job,
  Link,
  LinkType,
  Modality,
  Organization,
  Project,
  QueryLog,
  Segment,
  Source,
  Verification,
  VerificationState,
} from "@kg/core";

/** The things a short id in a link can stand for. */
export type IdPrefixKind = "Source" | "Artifact" | "Segment" | "Job";

export interface SegmentFilter {
  kinds?: ArtifactKind[];
  modalities?: Modality[];
  repos?: string[];
  sourceIds?: string[];
  artifactIds?: string[];
  /** Bitemporal point in time. Omitted means "current": valid now and not retracted. */
  asOf?: Instant;
  /** Include superseded, contradicted and removed segments (history questions). */
  includeHistory?: boolean;
  /** Only segments in these verification states (the verification page). */
  verification?: VerificationState[];
}

export interface ScoredId {
  id: string;
  score: number;
}

export function preserveAssessment(segment: Segment, current?: Segment): Segment {
  if (!current) return segment;
  const { verifiedAt: _at, priors: _priors, ...rest } = segment;
  return { ...rest, verification: current.verification, ...(current.verifiedAt ? { verifiedAt: current.verifiedAt } : {}),
    ...(current.priors ? { priors: current.priors } : {}) };
}

export interface ArtifactRevision {
  source: Source;
  previous: Artifact;
  artifact: Artifact;
  segments: Segment[];
  retired: Segment[];
  links: Link[];
  embeddings?: { model: string; dimensions: number; records: EmbeddingRecord[] };
}

export interface EmbeddingRecord {
  segmentId: string;
  vector: number[];
}

export interface ArtifactFilter {
  sourceId?: string;
  kinds?: ArtifactKind[];
  repo?: string;
  includeDeleted?: boolean;
  limit?: number;
  offset?: number;
}

export interface DecisionFilter {
  status?: DecisionStatus[];
  scope?: string[];
  asOf?: Instant;
  limit?: number;
}

export type SegmentPatch = Partial<Pick<Segment, "status" | "verification" | "verifiedAt" | "priors" | "authority" | "validTo" | "recordEnd">>;

/** A record in a project snapshot. Embeddings are carried separately per model. */
export type SnapshotRecord =
  | { type: "project"; data: Project }
  | { type: "source"; data: Source }
  | { type: "artifact"; data: Artifact }
  | { type: "segment"; data: Segment }
  | { type: "entity"; data: Entity }
  | { type: "coderef"; data: CodeRef }
  | { type: "link"; data: Link }
  | { type: "decision"; data: Decision }
  | { type: "claim"; data: Claim }
  | { type: "verification"; data: Verification }
  | { type: "convention"; data: Convention }
  | { type: "embedding"; model: string; dimensions: number; data: EmbeddingRecord };

/**
 * Everything the rest of the system knows about persistence. Two adapters: memory (tests, tiny
 * projects) and Neo4j (graph + vectors + full-text in one database). Every method is project-scoped.
 */
export interface KnowledgeStore {
  init(): Promise<void>;
  close(): Promise<void>;

  // hierarchy
  upsertOrganization(org: Organization): Promise<void>;
  listOrganizations(): Promise<Organization[]>;
  upsertProject(project: Project): Promise<void>;
  getProject(id: string): Promise<Project | undefined>;
  listProjects(organizationId?: string): Promise<Project[]>;
  /** Removes an organization node only; callers delete its projects first. */
  deleteOrganization(id: string): Promise<void>;

  // secrets and keys
  putCredential(c: Credential): Promise<void>;
  getCredential(id: string): Promise<Credential | undefined>;
  deleteCredential(id: string): Promise<void>;
  /** A project's credentials, ciphertext included; callers strip it before anything leaves the process. */
  listCredentials(projectId: string): Promise<Credential[]>;
  putApiKey(k: ApiKey): Promise<void>;
  findApiKeyByHash(hash: string): Promise<ApiKey | undefined>;
  listApiKeys(projectId: string): Promise<ApiKey[]>;
  touchApiKey(id: string, at: Instant): Promise<void>;

  // sources and artifacts
  upsertSource(s: Source): Promise<void>;
  replaceSourceIfCurrent(expected: Source, next: Source): Promise<boolean>;
  getSource(id: string): Promise<Source | undefined>;
  listSources(projectId: string): Promise<Source[]>;
  /** Removes a source and everything ingested from it: artifacts, segments, vectors, links. */
  purgeSource(id: string): Promise<{ artifacts: number; segments: number }>;
  publishRevision(revision: ArtifactRevision): Promise<boolean>;
  upsertArtifact(a: Artifact): Promise<void>;
  getArtifact(id: string): Promise<Artifact | undefined>;
  getArtifacts(ids: string[]): Promise<Artifact[]>;
  findArtifact(projectId: string, sourceId: string, externalId: string): Promise<Artifact | undefined>;
  listArtifacts(projectId: string, filter?: ArtifactFilter): Promise<Artifact[]>;
  /**
   * Ids in a project that start with `prefix`, for short ids in links: at most `limit`, so a caller can tell one match
   * from several. Only kinds a short id stands for.
   */
  findIdsByPrefix(projectId: string, kind: IdPrefixKind, prefix: string, limit?: number): Promise<string[]>;

  // segments, vectors, full-text
  upsertSegments(segments: Segment[]): Promise<void>;
  getSegments(ids: string[]): Promise<Segment[]>;
  /** Segments of an artifact; by default only those not yet retracted (recordEnd = FOREVER). */
  listSegmentsByArtifact(artifactId: string, includeRetracted?: boolean): Promise<Segment[]>;
  listSegments(projectId: string, filter?: SegmentFilter & { limit?: number; offset?: number }): Promise<Segment[]>;
  patchSegments(ids: string[], patch: SegmentPatch): Promise<void>;
  countSegments(projectId: string): Promise<number>;
  /** What each source of a project holds, history included: what removing it would delete. */
  countBySource(projectId: string): Promise<Record<string, { artifacts: number; segments: number }>>;
  /** What one source holds: its artifacts by kind and its segments by modality (counted as countBySource does). */
  sourceBreakdown(projectId: string, sourceId: string): Promise<{ kinds: Record<string, number>; modalities: Record<string, number> }>;
  setEmbeddings(model: string, dimensions: number, records: EmbeddingRecord[]): Promise<void>;
  /** Segment ids that have no vector for this model yet. */
  segmentsMissingEmbedding(projectId: string, model: string, dimensions: number, limit: number): Promise<string[]>;
  vectorSearch(projectId: string, model: string, dimensions: number, vector: number[], k: number, filter?: SegmentFilter): Promise<ScoredId[]>;
  textSearch(projectId: string, query: string, k: number, filter?: SegmentFilter): Promise<ScoredId[]>;

  // entities and code
  upsertEntities(entities: Entity[]): Promise<void>;
  listEntities(projectId: string, kinds?: Entity["kind"][]): Promise<Entity[]>;
  upsertCodeRefs(refs: CodeRef[]): Promise<void>;
  getCodeRef(projectId: string, symbolKey: string): Promise<CodeRef | undefined>;
  listCodeRefs(projectId: string, repo?: string): Promise<CodeRef[]>;

  // links
  upsertLinks(links: Link[]): Promise<void>;
  linksFrom(ids: string[], types?: LinkType[]): Promise<Link[]>;
  linksTo(ids: string[], types?: LinkType[]): Promise<Link[]>;
  setLinkRejected(id: string, rejected: boolean): Promise<void>;
  /** Removes links of the given types that originate at `fromIds` (used before re-linking a segment). */
  deleteLinksFrom(fromIds: string[], types: LinkType[], methods?: Link["method"][]): Promise<void>;

  // ledger
  upsertDecision(d: Decision): Promise<void>;
  getDecision(id: string): Promise<Decision | undefined>;
  listDecisions(projectId: string, filter?: DecisionFilter): Promise<Decision[]>;
  upsertClaims(claims: Claim[]): Promise<void>;
  listClaims(projectId: string, segmentIds?: string[]): Promise<Claim[]>;
  putVerification(v: Verification): Promise<void>;
  latestVerification(targetId: string): Promise<Verification | undefined>;
  /** Replace mined candidates; confirmed and rejected conventions are kept. */
  replaceConventions(projectId: string, repo: string | undefined, kind: Convention["kind"], conventions: Convention[]): Promise<void>;
  listConventions(projectId: string, repo?: string): Promise<Convention[]>;
  /** Record a person's review of a convention (confirm, reject, reword). Returns the updated one. */
  reviewConvention(id: string, review: ConventionReview): Promise<Convention | undefined>;

  // jobs
  enqueueJob(job: Job): Promise<void>;
  /**
   * Atomically claims the next queued job (lowest priority number, oldest first) whose `notBefore`
   * has passed at `at` (default now). The claimed job gets a fresh `claimId` and `heartbeatAt`.
   */
  claimJob(options: { heavyAllowed: boolean; kinds?: Job["kind"][]; at?: Instant }): Promise<Job | undefined>;
  /**
   * Ends a job. With `claimId`, only the claim that still holds the job may end it: a claim that was
   * reclaimed after its lease ran out returns false and changes nothing (D-086).
   */
  finishJob(id: string, state: "done" | "failed" | "cancelled", error?: string, claimId?: string): Promise<boolean>;
  deferJob(id: string, claimId: string, notBefore: Instant): Promise<boolean>;
  siteCooldown(site: string, extendUntil?: Instant): Promise<Instant | undefined>;
  /** Renews the lease of running jobs whose claim still holds. Returns the ids still held. */
  heartbeatJobs(claims: Array<{ id: string; claimId: string }>, at?: Instant): Promise<string[]>;
  /**
   * Atomically takes back running jobs not heard from since `staleBefore` (a killed process) and
   * applies `reclaimedJob`: queued again with backoff under the attempt limit, failed past it.
   * A job whose claim heartbeats in between is left alone. Returns the jobs as written.
   */
  reclaimStaleJobs(options: { staleBefore: Instant; policy: JobRetryPolicy; at?: Instant }): Promise<Job[]>;
  listJobs(projectId: string, states?: Job["state"][]): Promise<Job[]>;
  getJob(id: string): Promise<Job | undefined>;
  /** Cancels a job only while it is still queued. False when it was claimed or ended meanwhile. */
  cancelQueuedJob(id: string, at?: Instant): Promise<boolean>;
  /**
   * Queues a failed or cancelled job again, as new: attempts back to 0, error, claim and lease
   * cleared, payload kept. Returns the job as written, or undefined when it is in another state.
   */
  retryJob(id: string, at?: Instant): Promise<Job | undefined>;

  // logs
  logQuery(q: QueryLog): Promise<void>;
  updateQueryFeedback(id: string, helpful: string[], unhelpful: string[]): Promise<void>;
  listQueryLogs(projectId: string, limit?: number): Promise<QueryLog[]>;

  // snapshots
  exportProject(projectId: string): AsyncIterable<SnapshotRecord>;
  importRecords(records: AsyncIterable<SnapshotRecord> | Iterable<SnapshotRecord>): Promise<number>;
  deleteProject(projectId: string): Promise<void>;
}
