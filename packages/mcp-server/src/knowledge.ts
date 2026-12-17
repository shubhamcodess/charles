import { FOREVER, canSee, type Artifact, type ArtifactKind, type Segment, type Viewer } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { Channel } from "@kg/ledger";

/** Project summary for an agent's first call. */
export async function knowledgeOverview(store: KnowledgeStore, projectId: string, channel?: Channel, viewer?: Viewer) {
  const project = await store.getProject(projectId);
  const sources = await store.listSources(projectId);
  const artifacts = (await store.listArtifacts(projectId)).filter((a) => canSee(a, viewer));
  const byKind: Partial<Record<ArtifactKind, { count: number; newest?: string }>> = {};
  for (const a of artifacts) {
    const e = (byKind[a.kind] ??= { count: 0 });
    e.count++;
    const t = a.updatedAt ?? a.recordedAt;
    if (!e.newest || t > e.newest) e.newest = t;
  }
  const repos = [...new Set(artifacts.map((a) => a.repo).filter((r): r is string => !!r))].sort();
  // Open questions: what the channel would ask a person (proposed decisions, pending supersessions, gaps).
  const questions = channel ? await channel.questions(projectId, 100, viewer) : undefined;
  const proposed = questions ? [] : await store.listDecisions(projectId, { status: ["proposed"], limit: 1000 });
  const decisions = await store.listDecisions(projectId, { status: ["accepted"], limit: 10000 });
  return {
    project: { id: projectId, name: project?.name, description: project?.description },
    codeGraph: project?.codeGraph ? { paired: true, url: project.codeGraph.url, remoteProjectId: project.codeGraph.remoteProjectId } : { paired: false },
    // A total would count content the viewer may not read, so central-mode callers do not get one.
    ...(viewer ? {} : { segments: await store.countSegments(projectId) }),
    artifactsByKind: byKind,
    repositories: repos,
    sources: sources.map((s) => ({ id: s.id, kind: s.kind, name: s.name, route: s.route, lastSyncAt: s.lastSyncAt, ...(s.lastError ? { lastError: s.lastError } : {}) })),
    decisions: { current: decisions.length },
    openQuestions: questions ? { count: questions.length, byKind: countBy(questions.map((q) => q.kind)) } : { count: proposed.length },
  };
}

/** Per-source sync state and queued or running work. */
export async function ingestStatus(store: KnowledgeStore, projectId: string, viewer?: Viewer) {
  const sources = await store.listSources(projectId);
  const jobs = await store.listJobs(projectId, ["queued", "running", "failed"]);
  return {
    sources: sources.map((s) => ({
      id: s.id, kind: s.kind, name: s.name, route: s.route, schedule: s.schedule,
      lastSyncAt: s.lastSyncAt ?? null, lastError: s.lastError ?? null,
      ...(!viewer && (s.kind === "jira" || s.kind === "confluence") ? { scopeGeneration: s.scopeGeneration ?? 0,
        lastRun: s.lastRun?.scopeGeneration === (s.scopeGeneration ?? 0) ? s.lastRun : null } : {}),
      cursor: s.cursor ? summariseCursor(s.cursor) : null,
      partialFields: s.partialFields ?? [],
    })),
    jobs: jobs.slice(-50).map((j) => ({ id: j.id, kind: j.kind, state: j.state, attempts: j.attempts, notBefore: j.notBefore, sourceId: j.payload["sourceId"], createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt, error: j.error })),
  };
}

function summariseCursor(c: string): string {
  try {
    const o = JSON.parse(c) as Record<string, unknown>;
    return Object.entries(o).map(([k, v]) => `${k}=${typeof v === "object" && v ? `${Object.keys(v).length} entries` : String(v)}`).join(", ");
  } catch {
    return c.length > 80 ? `${c.slice(0, 77)}...` : c;
  }
}

export interface ReadArtifactResult {
  /** `media`: a picture or recording sits behind the artifact (served by the blob routes). */
  artifact: Pick<Artifact, "id" | "kind" | "title" | "url" | "repo" | "updatedAt" | "status" | "authority" | "version"> & { media: boolean };
  /** `validTo` only on a passage a later version replaced; `media`: a keyframe or picture of its own. */
  segments: Array<Pick<Segment, "id" | "ordinal" | "text" | "locator" | "status" | "verification" | "validFrom" | "tokenCount" | "modality"> & { validTo?: string; media: boolean }>;
  total: number;
  offset: number;
  nextOffset?: number;
}

/**
 * Exact text of an artifact, paged by segment. `id` may be an artifact or a segment id; a segment id
 * starts the page one segment before it, so the agent sees its neighbour. `heading` jumps to a section.
 */
export async function readArtifact(store: KnowledgeStore, projectId: string, input: { id: string; heading?: string; offset?: number; maxTokens?: number; includeHistory?: boolean }, viewer?: Viewer): Promise<ReadArtifactResult | undefined> {
  let artifactId = input.id;
  let startSegment: string | undefined;
  if (input.id.startsWith("seg_")) {
    const [s] = await store.getSegments([input.id]);
    if (!s || s.projectId !== projectId) return undefined;
    artifactId = s.artifactId;
    startSegment = s.id;
  }
  const a = await store.getArtifact(artifactId);
  // Not readable looks the same as not there.
  if (!a || a.projectId !== projectId || !canSee(a, viewer)) return undefined;
  const segs = (await store.listSegmentsByArtifact(a.id, !!input.includeHistory)).sort((x, y) => x.ordinal - y.ordinal || x.recordedAt.localeCompare(y.recordedAt));
  let offset = input.offset ?? 0;
  if (input.offset === undefined) {
    if (startSegment) offset = Math.max(0, segs.findIndex((s) => s.id === startSegment) - 1);
    else if (input.heading) {
      const h = input.heading.toLowerCase();
      const i = segs.findIndex((s) => (s.locator.headingPath ?? []).some((p) => p.toLowerCase().includes(h)));
      offset = Math.max(0, i);
    }
  }
  const max = Math.max(200, Math.min(input.maxTokens ?? 4000, 20_000));
  const page: Segment[] = [];
  let used = 0;
  for (let i = offset; i < segs.length; i++) {
    const s = segs[i]!;
    if (page.length && used + s.tokenCount > max) break;
    page.push(s);
    used += s.tokenCount;
  }
  const next = offset + page.length;
  return {
    artifact: { id: a.id, kind: a.kind, title: a.title, url: a.url, repo: a.repo, updatedAt: a.updatedAt, status: a.status, authority: a.authority, version: a.version, media: !!a.blob },
    segments: page.map((s) => ({
      id: s.id, ordinal: s.ordinal, text: s.text, locator: s.locator, status: s.status, verification: s.verification, validFrom: s.validFrom, tokenCount: s.tokenCount,
      modality: s.modality, media: !!s.blob, ...(s.validTo !== FOREVER ? { validTo: s.validTo } : {}),
    })),
    total: segs.length,
    offset,
    ...(next < segs.length ? { nextOffset: next } : {}),
  };
}

function countBy(xs: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[x] = (out[x] ?? 0) + 1;
  return out;
}
