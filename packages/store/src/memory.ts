import {
  FOREVER,
  cancelledJob,
  isStaleRunningJob,
  newId,
  reclaimedJob,
  retriedJob,
  tokenize,
  type ApiKey,
  type Artifact,
  type Claim,
  type CodeRef,
  type Convention,
  type ConventionReview,
  type Credential,
  type Decision,
  type Entity,
  type Instant,
  type JobRetryPolicy,
  type Job,
  type Link,
  type LinkType,
  type Organization,
  type Project,
  type QueryLog,
  type Segment,
  type Source,
  type Verification,
} from "@kg/core";
import { cosine, decisionMatches, segmentMatches } from "./filters.js";
import { preserveAssessment } from "./port.js";
import type {
  ArtifactFilter,
  DecisionFilter,
  ArtifactRevision,
  EmbeddingRecord,
  KnowledgeStore,
  ScoredId,
  SegmentFilter,
  SegmentPatch,
  SnapshotRecord,
  IdPrefixKind,
} from "./port.js";

const clone = <T>(x: T): T => structuredClone(x);

/** In-process store. Exact (brute-force) vector search and BM25 full-text. For tests and small projects. */
export class MemoryStore implements KnowledgeStore {
  private orgs = new Map<string, Organization>();
  private projects = new Map<string, Project>();
  private credentials = new Map<string, Credential>();
  private apiKeys = new Map<string, ApiKey>();
  private sources = new Map<string, Source>();
  private artifacts = new Map<string, Artifact>();
  private segments = new Map<string, Segment>();
  private vectors = new Map<string, Map<string, number[]>>(); // `${model}|${dims}` -> segmentId -> vector
  private entities = new Map<string, Entity>();
  private codeRefs = new Map<string, CodeRef>();
  private links = new Map<string, Link>();
  private decisions = new Map<string, Decision>();
  private claims = new Map<string, Claim>();
  private verifications = new Map<string, Verification>();
  private conventions = new Map<string, Convention>();
  private jobs = new Map<string, Job>();
  private queries = new Map<string, QueryLog>();

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  async upsertOrganization(org: Organization) {
    this.orgs.set(org.id, clone(org));
  }
  async listOrganizations() {
    return [...this.orgs.values()].map(clone);
  }
  async deleteOrganization(id: string) {
    this.orgs.delete(id);
  }
  async upsertProject(p: Project) {
    this.projects.set(p.id, clone(p));
  }
  async getProject(id: string) {
    const p = this.projects.get(id);
    return p && clone(p);
  }
  async listProjects(organizationId?: string) {
    return [...this.projects.values()].filter((p) => !organizationId || p.organizationId === organizationId).map(clone);
  }

  async putCredential(c: Credential) {
    this.credentials.set(c.id, clone(c));
  }
  async getCredential(id: string) {
    const c = this.credentials.get(id);
    return c && clone(c);
  }
  async deleteCredential(id: string) {
    this.credentials.delete(id);
  }
  async listCredentials(projectId: string) {
    return [...this.credentials.values()].filter((c) => c.projectId === projectId).map(clone);
  }
  async putApiKey(k: ApiKey) {
    this.apiKeys.set(k.id, clone(k));
  }
  async findApiKeyByHash(hash: string) {
    const k = [...this.apiKeys.values()].find((x) => x.hash === hash);
    return k && clone(k);
  }
  async listApiKeys(projectId: string) {
    return [...this.apiKeys.values()].filter((k) => k.projectId === projectId).map(clone);
  }
  async touchApiKey(id: string, at: Instant) {
    const k = this.apiKeys.get(id);
    if (k) k.lastUsedAt = at;
  }

  async upsertSource(s: Source) {
    this.sources.set(s.id, clone(s));
  }
  async replaceSourceIfCurrent(expected: Source, next: Source) {
    if (expected.id !== next.id || JSON.stringify(this.sources.get(expected.id)) !== JSON.stringify(expected)) return false;
    this.sources.set(next.id, clone(next));
    return true;
  }
  async getSource(id: string) {
    const s = this.sources.get(id);
    return s && clone(s);
  }
  async listSources(projectId: string) {
    return [...this.sources.values()].filter((s) => s.projectId === projectId).map(clone);
  }
  async purgeSource(id: string) {
    const arts = [...this.artifacts.values()].filter((a) => a.sourceId === id);
    const artIds = new Set(arts.map((a) => a.id));
    const segIds = new Set([...this.segments.values()].filter((s) => artIds.has(s.artifactId)).map((s) => s.id));
    for (const a of artIds) this.artifacts.delete(a);
    for (const s of segIds) this.segments.delete(s);
    for (const vecs of this.vectors.values()) for (const s of segIds) vecs.delete(s);
    for (const [lid, l] of this.links) if (segIds.has(l.from) || segIds.has(l.to) || artIds.has(l.from) || artIds.has(l.to)) this.links.delete(lid);
    for (const [cid, c] of this.claims) if (segIds.has(c.segmentId)) this.claims.delete(cid);
    this.sources.delete(id);
    return { artifacts: artIds.size, segments: segIds.size };
  }
  async publishRevision({ source, previous, artifact, segments, retired, links, embeddings }: ArtifactRevision) {
    const current = this.sources.get(source.id);
    if (!current || current.scopeGeneration !== source.scopeGeneration || current.credentialId !== source.credentialId ||
        current.projectId !== artifact.projectId || artifact.sourceId !== source.id || previous.id !== artifact.id ||
        JSON.stringify(this.artifacts.get(artifact.id)) !== JSON.stringify(previous)) return false;
    const revision = clone({ artifact, segments, retired, links });
    const ids = new Set(segments.map(segment => segment.id));
    if (embeddings) {
      if (embeddings.records.some(record => !ids.has(record.segmentId) || record.vector.length !== embeddings.dimensions)) throw new Error("Invalid revision vector");
      const vectors = this.vecMap(embeddings.model, embeddings.dimensions);
      for (const record of embeddings.records) vectors.set(record.segmentId, [...record.vector]);
    }
    for (const [id, link] of this.links) {
      if ((ids.has(link.from) && link.type === "NEXT") || (artifact.status === "live" && !artifact.metadata?.ingestPending && link.from === artifact.id &&
          ["LINKS_TO", "REFERENCES_TICKET", "DESCRIBES"].includes(link.type))) this.links.delete(id);
    }
    for (const segment of [...revision.retired, ...revision.segments]) {
      this.segments.set(segment.id, preserveAssessment(segment, this.segments.get(segment.id)));
    }
    for (const link of revision.links) {
      if (this.links.get(link.id)?.rejected) link.rejected = true;
      this.links.set(link.id, link);
    }
    this.artifacts.set(artifact.id, revision.artifact);
    return true;
  }
  async upsertArtifact(a: Artifact) {
    this.artifacts.set(a.id, clone(a));
  }
  async getArtifact(id: string) {
    const a = this.artifacts.get(id);
    return a && clone(a);
  }
  async getArtifacts(ids: string[]) {
    return ids.map((id) => this.artifacts.get(id)).filter((artifact): artifact is Artifact => !!artifact).map(clone);
  }
  async findArtifact(projectId: string, sourceId: string, externalId: string) {
    const a = [...this.artifacts.values()].find((x) => x.projectId === projectId && x.sourceId === sourceId && x.externalId === externalId);
    return a && clone(a);
  }
  async findIdsByPrefix(projectId: string, kind: IdPrefixKind, prefix: string, limit = 2) {
    const pool: Map<string, { id: string; projectId: string }> = { Source: this.sources, Artifact: this.artifacts, Segment: this.segments, Job: this.jobs }[kind];
    return [...pool.values()].filter((x) => x.projectId === projectId && x.id.startsWith(prefix)).map((x) => x.id).sort().slice(0, limit);
  }
  async listArtifacts(projectId: string, f: ArtifactFilter = {}) {
    const all = [...this.artifacts.values()]
      .filter(
        (a) =>
          a.projectId === projectId &&
          (!f.sourceId || a.sourceId === f.sourceId) &&
          (!f.kinds?.length || f.kinds.includes(a.kind)) &&
          (!f.repo || a.repo === f.repo) &&
          (f.includeDeleted || a.status === "live"),
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    const off = f.offset ?? 0;
    return all.slice(off, f.limit ? off + f.limit : undefined).map(clone);
  }

  async upsertSegments(segments: Segment[]) {
    for (const s of segments) this.segments.set(s.id, clone(s));
  }
  async getSegments(ids: string[]) {
    return ids.map((id) => this.segments.get(id)).filter((s): s is Segment => !!s).map(clone);
  }
  async listSegmentsByArtifact(artifactId: string, includeRetracted = false) {
    return [...this.segments.values()]
      .filter((s) => s.artifactId === artifactId && (includeRetracted || s.recordEnd === FOREVER))
      .sort((a, b) => a.ordinal - b.ordinal)
      .map(clone);
  }
  async listSegments(projectId: string, f: SegmentFilter & { limit?: number; offset?: number } = {}) {
    const all = [...this.segments.values()].filter((s) => s.projectId === projectId && segmentMatches(s, f)).sort((a, b) => a.id.localeCompare(b.id));
    const off = f.offset ?? 0;
    return all.slice(off, f.limit ? off + f.limit : undefined).map(clone);
  }
  async patchSegments(ids: string[], patch: SegmentPatch) {
    for (const id of ids) {
      const s = this.segments.get(id);
      if (s) Object.assign(s, clone(patch));
    }
  }
  async countSegments(projectId: string) {
    let n = 0;
    for (const s of this.segments.values()) if (s.projectId === projectId) n++;
    return n;
  }
  async countBySource(projectId: string) {
    const out: Record<string, { artifacts: number; segments: number }> = {};
    for (const a of this.artifacts.values()) if (a.projectId === projectId) (out[a.sourceId] ??= { artifacts: 0, segments: 0 }).artifacts++;
    for (const s of this.segments.values()) if (s.projectId === projectId) (out[s.sourceId] ??= { artifacts: 0, segments: 0 }).segments++;
    return out;
  }
  async sourceBreakdown(projectId: string, sourceId: string) {
    const kinds: Record<string, number> = {};
    const modalities: Record<string, number> = {};
    for (const a of this.artifacts.values()) if (a.projectId === projectId && a.sourceId === sourceId) kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
    for (const s of this.segments.values()) if (s.projectId === projectId && s.sourceId === sourceId) modalities[s.modality] = (modalities[s.modality] ?? 0) + 1;
    return { kinds, modalities };
  }
  private vecMap(model: string, dims: number) {
    const key = `${model}|${dims}`;
    let m = this.vectors.get(key);
    if (!m) this.vectors.set(key, (m = new Map()));
    return m;
  }
  async setEmbeddings(model: string, dimensions: number, records: EmbeddingRecord[]) {
    const m = this.vecMap(model, dimensions);
    for (const r of records) {
      if (r.vector.length !== dimensions) throw new Error(`vector has ${r.vector.length} dims, expected ${dimensions}`);
      m.set(r.segmentId, [...r.vector]);
    }
  }
  async segmentsMissingEmbedding(projectId: string, model: string, dimensions: number, limit: number) {
    const m = this.vecMap(model, dimensions);
    const out: string[] = [];
    for (const s of this.segments.values()) {
      if (s.projectId === projectId && s.recordEnd === FOREVER && !m.has(s.id)) out.push(s.id);
      if (out.length >= limit) break;
    }
    return out;
  }
  async vectorSearch(projectId: string, model: string, dimensions: number, vector: number[], k: number, filter?: SegmentFilter) {
    const m = this.vecMap(model, dimensions);
    const out: ScoredId[] = [];
    for (const [id, v] of m) {
      const s = this.segments.get(id);
      if (!s || s.projectId !== projectId || !segmentMatches(s, filter)) continue;
      out.push({ id, score: cosine(vector, v) });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, k);
  }
  async textSearch(projectId: string, query: string, k: number, filter?: SegmentFilter) {
    const q = [...new Set(tokenize(query))];
    if (q.length === 0) return [];
    const docs = [...this.segments.values()].filter((s) => s.projectId === projectId && segmentMatches(s, filter));
    const tokenized = docs.map((d) => tokenize(d.text));
    const avg = tokenized.reduce((a, t) => a + t.length, 0) / Math.max(1, tokenized.length);
    const df = new Map<string, number>();
    for (const toks of tokenized) for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
    const N = docs.length;
    const out: ScoredId[] = [];
    docs.forEach((d, i) => {
      const toks = tokenized[i]!;
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      let score = 0;
      for (const t of q) {
        const f = tf.get(t) ?? 0;
        if (!f) continue;
        const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
        score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * toks.length) / (avg || 1)));
      }
      if (score > 0) out.push({ id: d.id, score });
    });
    return out.sort((a, b) => b.score - a.score).slice(0, k);
  }

  async upsertEntities(entities: Entity[]) {
    for (const e of entities) this.entities.set(e.id, clone(e));
  }
  async listEntities(projectId: string, kinds?: Entity["kind"][]) {
    return [...this.entities.values()].filter((e) => e.projectId === projectId && (!kinds?.length || kinds.includes(e.kind))).map(clone);
  }
  async upsertCodeRefs(refs: CodeRef[]) {
    for (const r of refs) this.codeRefs.set(r.id, clone(r));
  }
  async getCodeRef(projectId: string, symbolKey: string) {
    const r = [...this.codeRefs.values()].find((x) => x.projectId === projectId && x.symbolKey === symbolKey);
    return r && clone(r);
  }
  async listCodeRefs(projectId: string, repo?: string) {
    return [...this.codeRefs.values()].filter((r) => r.projectId === projectId && (!repo || r.repo === repo)).map(clone);
  }

  async upsertLinks(links: Link[]) {
    for (const l of links) {
      const prev = this.links.get(l.id);
      this.links.set(l.id, { ...clone(l), ...(prev?.rejected ? { rejected: true } : {}) });
    }
  }
  async linksFrom(ids: string[], types?: LinkType[]) {
    const set = new Set(ids);
    return [...this.links.values()].filter((l) => set.has(l.from) && (!types?.length || types.includes(l.type))).map(clone);
  }
  async linksTo(ids: string[], types?: LinkType[]) {
    const set = new Set(ids);
    return [...this.links.values()].filter((l) => set.has(l.to) && (!types?.length || types.includes(l.type))).map(clone);
  }
  async setLinkRejected(id: string, rejected: boolean) {
    const l = this.links.get(id);
    if (l) l.rejected = rejected;
  }
  async deleteLinksFrom(fromIds: string[], types: LinkType[], methods?: Link["method"][]) {
    const set = new Set(fromIds);
    for (const [id, l] of this.links)
      if (set.has(l.from) && types.includes(l.type) && (!methods?.length || methods.includes(l.method)) && !l.rejected) this.links.delete(id);
  }

  async upsertDecision(d: Decision) {
    this.decisions.set(d.id, clone(d));
  }
  async getDecision(id: string) {
    const d = this.decisions.get(id);
    return d && clone(d);
  }
  async listDecisions(projectId: string, f?: DecisionFilter) {
    return [...this.decisions.values()]
      .filter((d) => d.projectId === projectId && decisionMatches(d, f))
      .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt))
      .slice(0, f?.limit)
      .map(clone);
  }
  async upsertClaims(claims: Claim[]) {
    for (const c of claims) this.claims.set(c.id, clone(c));
  }
  async listClaims(projectId: string, segmentIds?: string[]) {
    const set = segmentIds && new Set(segmentIds);
    return [...this.claims.values()].filter((c) => c.projectId === projectId && (!set || set.has(c.segmentId))).map(clone);
  }
  async putVerification(v: Verification) {
    this.verifications.set(v.id, clone(v));
  }
  async latestVerification(targetId: string) {
    const v = [...this.verifications.values()].filter((x) => x.targetId === targetId).sort((a, b) => b.at.localeCompare(a.at))[0];
    return v && clone(v);
  }
  async replaceConventions(projectId: string, repo: string | undefined, kind: Convention["kind"], conventions: Convention[]) {
    for (const [id, c] of this.conventions) if (c.projectId === projectId && c.repo === repo && c.kind === kind && !c.confirmed && !c.rejected) this.conventions.delete(id);
    for (const c of conventions) {
      const prev = this.conventions.get(c.id);
      if (!prev?.confirmed && !prev?.rejected) this.conventions.set(c.id, clone(c));
    }
  }
  async reviewConvention(id: string, review: ConventionReview) {
    const c = this.conventions.get(id);
    if (!c) return undefined;
    const next = { ...c, ...review };
    this.conventions.set(id, clone(next));
    return clone(next);
  }
  async listConventions(projectId: string, repo?: string) {
    return [...this.conventions.values()].filter((c) => c.projectId === projectId && (!repo || c.repo === repo)).map(clone);
  }

  async enqueueJob(job: Job) {
    this.jobs.set(job.id, clone(job));
  }
  async claimJob(o: { heavyAllowed: boolean; kinds?: Job["kind"][]; at?: Instant }) {
    const at = o.at ?? new Date().toISOString();
    const next = [...this.jobs.values()]
      .filter(job => {
        const prior = typeof job.payload.afterJobId === "string" ? this.jobs.get(job.payload.afterJobId) : undefined;
        return prior?.state !== "queued" && prior?.state !== "running";
      })
      .filter((j) => j.state === "queued" && (!j.notBefore || j.notBefore <= at) && (o.heavyAllowed || !j.heavy) && (!o.kinds?.length || o.kinds.includes(j.kind)))
      .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))[0];
    if (!next) return undefined;
    delete next.notBefore;
    next.state = "running";
    next.startedAt = at;
    next.heartbeatAt = at;
    next.claimId = newId("claim");
    next.attempts += 1;
    return clone(next);
  }
  private readonly cooldowns = new Map<string, Instant>();
  async siteCooldown(site: string, extendUntil?: Instant) {
    const current = this.cooldowns.get(site);
    if (extendUntil && (!current || current < extendUntil)) this.cooldowns.set(site, extendUntil);
    return this.cooldowns.get(site);
  }
  async deferJob(id: string, claimId: string, notBefore: Instant) {
    const job = this.jobs.get(id);
    if (!job || job.state !== "running" || job.claimId !== claimId) return false;
    job.state = "queued";
    job.notBefore = notBefore;
    job.attempts = Math.max(0, job.attempts - 1);
    delete job.startedAt;
    delete job.heartbeatAt;
    delete job.claimId;
    return true;
  }
  async finishJob(id: string, state: "done" | "failed" | "cancelled", error?: string, claimId?: string) {
    const j = this.jobs.get(id);
    if (!j) return false;
    if (claimId !== undefined && (j.claimId !== claimId || j.state !== "running")) return false;
    j.state = state;
    j.finishedAt = new Date().toISOString();
    if (error) j.error = error;
    return true;
  }
  async heartbeatJobs(claims: Array<{ id: string; claimId: string }>, at?: Instant) {
    const held: string[] = [];
    for (const c of claims) {
      const j = this.jobs.get(c.id);
      if (!j || j.state !== "running" || j.claimId !== c.claimId) continue;
      j.heartbeatAt = at ?? new Date().toISOString();
      held.push(c.id);
    }
    return held;
  }
  async reclaimStaleJobs(o: { staleBefore: Instant; policy: JobRetryPolicy; at?: Instant }) {
    const at = o.at ?? new Date().toISOString();
    const out: Job[] = [];
    for (const j of [...this.jobs.values()]) {
      if (!isStaleRunningJob(j, o.staleBefore)) continue;
      const next = reclaimedJob(j, o.policy, at);
      this.jobs.set(j.id, next);
      out.push(clone(next));
    }
    return out;
  }
  async listJobs(projectId: string, states?: Job["state"][]) {
    return [...this.jobs.values()].filter((j) => j.projectId === projectId && (!states?.length || states.includes(j.state))).map(clone);
  }
  async getJob(id: string) {
    const j = this.jobs.get(id);
    return j && clone(j);
  }
  async cancelQueuedJob(id: string, at?: Instant) {
    const j = this.jobs.get(id);
    if (!j || j.state !== "queued") return false;
    this.jobs.set(id, cancelledJob(j, at ?? new Date().toISOString()));
    return true;
  }
  async retryJob(id: string, _at?: Instant) {
    const j = this.jobs.get(id);
    if (!j || (j.state !== "failed" && j.state !== "cancelled")) return undefined;
    const next = retriedJob(j);
    this.jobs.set(id, next);
    return clone(next);
  }

  async logQuery(q: QueryLog) {
    this.queries.set(q.id, clone(q));
  }
  async updateQueryFeedback(id: string, helpful: string[], unhelpful: string[]) {
    const q = this.queries.get(id);
    if (q) {
      q.helpful = [...new Set([...(q.helpful ?? []), ...helpful])];
      q.unhelpful = [...new Set([...(q.unhelpful ?? []), ...unhelpful])];
    }
  }
  async listQueryLogs(projectId: string, limit = 1000) {
    return [...this.queries.values()].filter((q) => q.projectId === projectId).sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit).map(clone);
  }

  async *exportProject(projectId: string): AsyncIterable<SnapshotRecord> {
    const p = this.projects.get(projectId);
    if (!p) return;
    yield { type: "project", data: clone(p) };
    for (const s of this.sources.values()) if (s.projectId === projectId) yield { type: "source", data: { ...clone(s), credentialId: undefined } };
    for (const a of this.artifacts.values()) if (a.projectId === projectId) yield { type: "artifact", data: clone(a) };
    const segIds = new Set<string>();
    for (const s of this.segments.values())
      if (s.projectId === projectId) {
        segIds.add(s.id);
        yield { type: "segment", data: clone(s) };
      }
    for (const e of this.entities.values()) if (e.projectId === projectId) yield { type: "entity", data: clone(e) };
    for (const r of this.codeRefs.values()) if (r.projectId === projectId) yield { type: "coderef", data: clone(r) };
    for (const l of this.links.values()) if (l.projectId === projectId) yield { type: "link", data: clone(l) };
    for (const d of this.decisions.values()) if (d.projectId === projectId) yield { type: "decision", data: clone(d) };
    for (const c of this.claims.values()) if (c.projectId === projectId) yield { type: "claim", data: clone(c) };
    for (const v of this.verifications.values()) if (v.projectId === projectId) yield { type: "verification", data: clone(v) };
    for (const c of this.conventions.values()) if (c.projectId === projectId) yield { type: "convention", data: clone(c) };
    for (const [key, m] of this.vectors) {
      const [model, dims] = key.split("|");
      for (const [segmentId, vector] of m)
        if (segIds.has(segmentId)) yield { type: "embedding", model: model!, dimensions: Number(dims), data: { segmentId, vector: [...vector] } };
    }
  }

  async importRecords(records: AsyncIterable<SnapshotRecord> | Iterable<SnapshotRecord>) {
    let n = 0;
    for await (const r of records as AsyncIterable<SnapshotRecord>) {
      n++;
      switch (r.type) {
        case "project": await this.upsertProject(r.data); break;
        case "source": await this.upsertSource(r.data); break;
        case "artifact": await this.upsertArtifact(r.data); break;
        case "segment": await this.upsertSegments([r.data]); break;
        case "entity": await this.upsertEntities([r.data]); break;
        case "coderef": await this.upsertCodeRefs([r.data]); break;
        case "link": await this.upsertLinks([r.data]); break;
        case "decision": await this.upsertDecision(r.data); break;
        case "claim": await this.upsertClaims([r.data]); break;
        case "verification": await this.putVerification(r.data); break;
        case "convention": this.conventions.set(r.data.id, clone(r.data)); break;
        case "embedding": await this.setEmbeddings(r.model, r.dimensions, [r.data]); break;
      }
    }
    return n;
  }

  async deleteProject(projectId: string) {
    for (const s of await this.listSources(projectId)) await this.purgeSource(s.id);
    const drop = <T extends { projectId: string }>(m: Map<string, T>) => {
      for (const [id, x] of m) if (x.projectId === projectId) m.delete(id);
    };
    drop(this.segments);
    drop(this.artifacts);
    drop(this.entities);
    drop(this.codeRefs);
    drop(this.links);
    drop(this.decisions);
    drop(this.claims);
    drop(this.verifications);
    drop(this.conventions);
    drop(this.jobs);
    drop(this.queries);
    drop(this.apiKeys);
    drop(this.credentials);
    this.projects.delete(projectId);
  }
}
