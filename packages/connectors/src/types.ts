import type { ArtifactKind, Entity, Instant, Locator, Modality, Source } from "@kg/core";
import type { DocumentConverter, MediaProcessor, Transcriber, VisionDescriber } from "@kg/inference";

/**
 * A structured block of a canonical document. Connectors keep the source's own structure
 * (headings, comments, review threads, transcript turns); the segmenter decides the final sizes.
 */
export interface DocumentBlock {
  headingPath: string[];
  text: string;
  modality?: Modality;
  /** "table" and "code" blocks are kept whole where possible. */
  kind?: "text" | "table" | "code" | "comment";
  locator?: Partial<Locator>;
  author?: string;
  at?: Instant;
  /** Hard boundary: never merge this block with its neighbours (comments, commits, review threads). */
  standalone?: boolean;
  /** Blob (relative to the data directory) this block was read from: an image, or a video frame. */
  blob?: string;
}

/** A reference from a document to something else, resolved by the pipeline. */
export type DocumentReference =
  | { type: "url"; url: string }
  | { type: "ticket"; key: string }
  | { type: "artifact"; externalId: string; sourceKind?: string };

/** What every connector produces: Markdown-ish text plus structure, locators and provenance. */
export interface CanonicalDocument {
  /** Id in the source system: page id, issue key, PR number, commit sha, file path. */
  externalId: string;
  kind: ArtifactKind;
  title: string;
  url?: string;
  authors: string[];
  createdAt?: Instant;
  updatedAt?: Instant;
  repo?: string;
  acl?: string[];
  blocks: DocumentBlock[];
  references?: DocumentReference[];
  /** Unified diff for commits, mapped onto code by the git chain. */
  diff?: string;
  commit?: string;
  /** Media file on this machine (images, recordings), copied into the blob store by the pipeline. */
  mediaPath?: string;
  /** Hash-addressed copy of the media file, relative to the data directory (set by the media step). */
  blob?: string;
  /** Fields the route could not read in full; the pipeline lowers authority. */
  partialFields?: string[];
  metadata?: Record<string, unknown>;
}

export type ConnectorEvent =
  | { type: "document"; doc: CanonicalDocument }
  /** The artifact no longer exists in the source; it becomes a tombstone. */
  | { type: "deleted"; externalId: string }
  /** Everything before this point is durable; resume from here next time. */
  | { type: "cursor"; cursor: string }
  /** Entities the source defines authoritatively (Jira project keys, tickets, repositories). */
  | { type: "entities"; entities: Array<Omit<Entity, "id" | "projectId">> }
  /** Full listing of live external ids (for sources that can't report deletions). */
  | { type: "inventory"; externalIds: string[] };

export interface ConnectorLogger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
}

export interface ConnectorContext {
  atlassianBackfill?: {
    resume?: { token: string; newest?: string; processed?: number; total?: number };
    invalidate: () => void;
    save: (token: string, newest?: string, processed?: number, total?: number) => Promise<void>;
  };
  source: Source;
  /** Decrypted credential for this source, if it has one. Never log it. */
  secret(): Promise<string | undefined>;
  /** Store a refreshed secret (OAuth refresh tokens rotate). */
  updateSecret?(value: string): Promise<void>;
  /** Working directory for this source under the data dir (mirrors, unpacked exports). */
  workDir: string;
  missingPages?(externalIds: string[]): Promise<string[]>;
  deltaOnly?: boolean;
  priorImages?(externalId: string): Promise<Map<string, string>>;
  converters: DocumentConverter[];
  media?: { processor: MediaProcessor; transcriber: Transcriber; vision: VisionDescriber };
  fetch: typeof fetch;
  log: ConnectorLogger;
  signal?: AbortSignal;
}

export interface Connector {
  readPage?(ctx: ConnectorContext, pageId: string): Promise<CanonicalDocument>;
  readonly kind: string;
  /** Stream changes since `cursor` (or everything when undefined). Newest first where the source allows. */
  sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent>;
}

export const silentLogger: ConnectorLogger = { info() {}, warn() {} };
