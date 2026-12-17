import type { Bitemporal, Instant } from "./time.js";

// ---------------------------------------------------------------------------
// Hierarchy
// ---------------------------------------------------------------------------

export interface Organization {
  id: string;
  name: string;
  createdAt: Instant;
}

export interface Project {
  id: string;
  organizationId: string;
  name: string;
  description?: string;
  createdAt: Instant;
  /** Optional pairing with a code-graph project (read over its MCP server). */
  codeGraph?: CodeGraphPairing;
}

export interface CodeGraphPairing {
  /** MCP endpoint of the code-graph server, e.g. http://localhost:8080/mcp */
  url: string;
  /** Id of the stored, encrypted credential that holds the code-graph project's API key. */
  credentialId: string;
  /** Code-graph project id, if the server needs it in addition to the key. */
  remoteProjectId?: string;
}

// ---------------------------------------------------------------------------
// Sources and ingestion
// ---------------------------------------------------------------------------

export const SOURCE_KINDS = [
  "git", // a git repository (commits, docs, ADRs in the tree)
  "github", // pull requests and review threads on github.com
  "confluence",
  "jira",
  "folder", // a local folder of documents, images, recordings
  "upload", // files handed over once (zip exports, single files)
  "channel", // the interview channel: notes, decisions, attachments, voice
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** How an Atlassian (or any other) source is reached. */
export type AccessRoute = "rest-token" | "mcp-oauth" | "export-upload" | "local";

export interface Source {
  id: string;
  projectId: string;
  kind: SourceKind;
  name: string;
  route: AccessRoute;
  /** Kind-specific starting point: repo URL, space key + page id, JQL, folder path... */
  root: Record<string, string>;
  scopeGeneration?: number;
  encryptedBackfill?: string;
  processingFingerprint?: string;
  lastInventoryAt?: Instant;
  lastRun?: { documents: number; unchanged: number; requests: number; partialFields: string[]; scopeGeneration: number; completedAt: Instant };
  /** Opaque, connector-owned cursor that makes re-runs incremental. */
  cursor?: string;
  credentialId?: string;
  /** Cron-like schedule string or "manual". */
  schedule: string;
  createdAt: Instant;
  lastSyncAt?: Instant;
  lastError?: string;
  /** Fields this route could not read in full (e.g. MCP route has no comments). Lowers authority. */
  partialFields?: string[];
}

export const ARTIFACT_KINDS = [
  "page",
  "issue",
  "pull-request",
  "review-thread",
  "commit",
  "adr",
  "document",
  "diagram",
  "image",
  "video",
  "audio",
  "note",
  "message",
  "decision-record",
  "symbol-card",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export type ArtifactStatus = "live" | "deleted" | "archived";

/** One thing a person would open. Versions are kept; the newest is live. */
export interface Artifact {
  id: string;
  projectId: string;
  sourceId: string;
  kind: ArtifactKind;
  /** Id in the source system (page id, issue key, PR number, commit sha, file path). */
  externalId: string;
  url?: string;
  title: string;
  authors: string[];
  createdAt?: Instant;
  updatedAt?: Instant;
  version: number;
  contentHash: string;
  status: ArtifactStatus;
  /** 0..1, higher means more authoritative (see authority.ts). */
  authority: number;
  /** Who may read it in the source system (page restrictions, security level). */
  acl?: string[];
  visibility?: "unknown" | "restricted" | "confirmed_project_visible";
  /** Repository this artifact belongs to, if any (commits, PRs, files in a repo). */
  repo?: string;
  /** Path to a blob under the data directory (images, recordings), addressed by hash. */
  blob?: string;
  metadata?: Record<string, unknown>;
  recordedAt: Instant;
}

export const MODALITIES = ["text", "code", "table", "image", "frame", "transcript"] as const;
export type Modality = (typeof MODALITIES)[number];

export type VerificationState = "unverified" | "verified" | "drifted" | "unverifiable";
export type SegmentStatus = "live" | "superseded" | "contradicted" | "removed";

/** Where in an artifact a segment sits. Every field is optional; use what the medium has. */
export interface Locator {
  imageFingerprint?: string;
  headingPath?: string[];
  page?: number;
  lineStart?: number;
  lineEnd?: number;
  /** Seconds from start, for audio and video. */
  timeStart?: number;
  timeEnd?: number;
  /** x, y, width, height in pixels for regions of images. */
  box?: [number, number, number, number];
  path?: string;
  commit?: string;
}

/** The unit that is embedded, retrieved, ranked and cited. */
export interface Segment extends Bitemporal {
  id: string;
  projectId: string;
  sourceId: string;
  artifactId: string;
  /** Kind of the parent artifact, copied for cheap filtering. */
  kind: ArtifactKind;
  ordinal: number;
  modality: Modality;
  /** Normalized text shown to agents and indexed for full-text search. */
  text: string;
  /** What is embedded: title and heading path prefixed to the text, for context at zero model cost. */
  embedText: string;
  locator: Locator;
  contentHash: string;
  tokenCount: number;
  authority: number;
  status: SegmentStatus;
  verification: VerificationState;
  /** Commit at which `verification` was decided. */
  verifiedAt?: string;
  /** Precomputed ranking priors, refreshed by events (never at query time). */
  priors?: SegmentPriors;
  blob?: string;
  repo?: string;
}

export interface SegmentPriors {
  popularity: number;
  /** True if the segment refers to a superseded decision. */
  refersToSuperseded?: boolean;
}

// ---------------------------------------------------------------------------
// Entities, code references and links
// ---------------------------------------------------------------------------

export const ENTITY_KINDS = [
  "service",
  "endpoint",
  "topic",
  "table",
  "config-key",
  "component",
  "person",
  "team",
  "term",
  "ticket",
  "release",
  "repository",
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface Entity {
  id: string;
  projectId: string;
  siteId?: string;
  kind: EntityKind;
  /** Canonical key from the code graph or source system, never invented. */
  key: string;
  name: string;
  aliases?: string[];
}

export type CodeKind = "class" | "interface" | "enum" | "method" | "endpoint" | "config-key" | "topic" | "service" | "file";

/** Stable bridge to a code-graph node that survives re-scans. */
export interface CodeRef {
  id: string;
  projectId: string;
  symbolKey: string;
  repo: string;
  kind: CodeKind;
  fqn: string;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  lastSeenCommit?: string;
  exists: boolean;
}

/** How a link was made. `model`: a decision model judged it (decision extraction, the three-way check). */
export type LinkMethod = "lexicon" | "git-chain" | "structural" | "diagram" | "semantic" | "model" | "manual" | "source-link";

export type LinkType =
  | "MENTIONS"
  | "CHANGES"
  | "REVIEWS"
  | "REFERENCES_TICKET"
  | "LINKS_TO"
  | "DESCRIBES"
  | "NEXT"
  | "SUPERSEDES"
  | "CONTRADICTS"
  | "EVIDENCED_BY"
  | "AFFECTS"
  | "PREVIOUS_VERSION";

/** A typed, evidenced edge. `from`/`to` are ids of segments, artifacts, entities, code refs or decisions. */
export interface Link {
  id: string;
  projectId: string;
  type: LinkType;
  from: string;
  to: string;
  method: LinkMethod;
  confidence: number;
  /** The matched text or reason, shown to agents as "why linked". */
  evidence?: string;
  /** Code-graph commit the link was matched against. */
  commit?: string;
  createdAt: Instant;
  /** Set when a person or agent rejected the link. */
  rejected?: boolean;
  props?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export type DecisionStatus = "proposed" | "accepted" | "superseded" | "reverted" | "rejected";
export type DecisionOrigin = "human" | "agent";

export interface Decision extends Bitemporal {
  id: string;
  projectId: string;
  statement: string;
  rationale?: string;
  /** Scope names, resolved against the lexicon where possible (services, components, repos). */
  scope: string[];
  status: DecisionStatus;
  decidedAt: Instant;
  deciders: string[];
  alternatives?: string[];
  authority: number;
  confidence: number;
  origin: DecisionOrigin;
  /** Segment ids the decision rests on. */
  evidence: string[];
  supersededBy?: string;
  author?: string;
}

export type ClaimPredicate =
  | "exists"
  | "calls"
  | "publishes-to"
  | "consumes-from"
  | "reads-config"
  | "exposes-route"
  | "behaviour";

export interface Claim {
  id: string;
  projectId: string;
  subject: string;
  predicate: ClaimPredicate;
  object?: string;
  segmentId: string;
  text: string;
}

export type Verdict = "supported" | "contradicted" | "insufficient";

export interface Verification {
  id: string;
  projectId: string;
  targetId: string; // claim or segment id
  verdict: Verdict;
  commit?: string;
  at: Instant;
  method: "code-graph" | "model" | "agent" | "human";
  evidence?: string;
}

export interface Convention {
  id: string;
  projectId: string;
  repo?: string;
  rule: string;
  kind: "commit" | "review";
  support: number;
  total: number;
  examples: string[];
  firstSeen?: Instant;
  lastSeen?: Instant;
  /** A person said it is a rule. Mining never removes a confirmed convention. */
  confirmed: boolean;
  /** A person said it is not a rule. Mining keeps it so the same candidate is not offered again. */
  rejected?: boolean;
  reviewedBy?: string;
  reviewedAt?: Instant;
}

export type ConventionReview = Pick<Convention, "confirmed"> & Partial<Pick<Convention, "rejected" | "reviewedBy" | "reviewedAt" | "rule">>;

// ---------------------------------------------------------------------------
// Access and operations
// ---------------------------------------------------------------------------

export type KeyScope = "read" | "write" | "admin";

export interface ApiKey {
  id: string;
  projectId: string;
  name: string;
  /** SHA-256 of the full key. The key itself is shown once and never stored. */
  hash: string;
  prefix: string;
  scopes: KeyScope[];
  /** Who this key speaks for, matched against artifact ACLs in central mode (see access.ts). */
  principals?: string[];
  createdAt: Instant;
  lastUsedAt?: Instant;
  revoked?: boolean;
}

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled";
export type JobKind = "sync-source" | "embed" | "media" | "verify" | "relink" | "reembed" | "conventions";

export interface Job {
  id: string;
  projectId: string;
  kind: JobKind;
  /** Lower runs first. Interactive record calls use 0, backfill uses 100. */
  priority: number;
  heavy: boolean;
  state: JobState;
  payload: Record<string, unknown>;
  createdAt: Instant;
  startedAt?: Instant;
  finishedAt?: Instant;
  error?: string;
  attempts: number;
  /** Token of the current claim; a finish or heartbeat carrying an older token is ignored (D-086). */
  claimId?: string;
  /** Last sign of life from the process running the job; a lease past it lets another process reclaim the job. */
  heartbeatAt?: Instant;
  /** A queued job is not claimed before this time (backoff after a reclaim). */
  notBefore?: Instant;
}

/** A logged query, the raw material for evaluation and learning-to-rank. */
export interface QueryLog {
  id: string;
  projectId: string;
  tool: string;
  query: string;
  at: Instant;
  resultIds: string[];
  features?: Record<string, Record<string, number>>;
  helpful?: string[];
  unhelpful?: string[];
}

/** An encrypted secret (PAT, API token, MCP refresh token, code-graph key). Never returned by any tool. */
export interface Credential {
  id: string;
  projectId: string;
  kind: "github-pat" | "atlassian-token" | "atlassian-pat" | "mcp-oauth" | "code-graph-key" | "other";
  label: string;
  /** base64(iv | authTag | ciphertext), AES-256-GCM. */
  ciphertext: string;
  createdAt: Instant;
}
