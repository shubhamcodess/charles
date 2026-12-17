import neo4j, { type Driver, type ManagedTransaction, type Session } from "neo4j-driver";
import {
  FOREVER,
  cancelledJob,
  isStaleRunningJob,
  newId,
  reclaimedJob,
  retriedJob,
  tokenize,
  vectorIndexName,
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
  type Job,
  type JobRetryPolicy,
  type Link,
  type LinkType,
  type Organization,
  type Project,
  type QueryLog,
  type Segment,
  type Source,
  type Verification,
} from "@kg/core";
import { decisionMatches, segmentMatches } from "./filters.js";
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

export interface Neo4jOptions {
  uri: string;
  user: string;
  password: string;
  database?: string;
  /** Enable binary/scalar quantization on vector indexes (Neo4j 5.23+). */
  quantization?: boolean;
}

const LINK_TYPES: ReadonlySet<LinkType> = new Set<LinkType>([
  "MENTIONS", "CHANGES", "REVIEWS", "REFERENCES_TICKET", "LINKS_TO", "DESCRIBES", "NEXT",
  "SUPERSEDES", "CONTRADICTS", "EVIDENCED_BY", "AFFECTS", "PREVIOUS_VERSION",
]);

const LABELS = [
  "Organization", "Project", "Credential", "ApiKey", "Source", "Artifact", "Segment", "Entity", "CodeRef",
  "Decision", "Claim", "Verification", "Convention", "Job", "QueryLog",
] as const;
type Label = (typeof LABELS)[number];

/** Scalar properties copied out of the JSON document so Cypher can filter and index them. */
const SCALARS: Partial<Record<Label, string[]>> = {
  Project: ["organizationId"],
  ApiKey: ["hash"],
  Source: ["kind"],
  Artifact: ["sourceId", "externalId", "kind", "repo", "status"],
  Segment: ["sourceId", "artifactId", "kind", "modality", "repo", "status", "text", "ordinal", "validFrom", "validTo", "recordedAt", "recordEnd"],
  Entity: ["kind", "key"],
  CodeRef: ["symbolKey", "repo"],
  Decision: ["status", "decidedAt"],
  Claim: ["segmentId"],
  Verification: ["targetId", "at"],
  Convention: ["repo", "kind", "confirmed", "rejected"],
  Job: ["state", "priority", "heavy", "kind", "createdAt", "claimId", "heartbeatAt", "notBefore"],
  QueryLog: ["at"],
};

function props(label: Label, obj: { id: string; projectId?: string }): Record<string, unknown> {
  const p: Record<string, unknown> = { id: obj.id, projectId: obj.projectId ?? null, doc: JSON.stringify(obj) };
  for (const k of SCALARS[label] ?? []) {
    const v = (obj as unknown as Record<string, unknown>)[k];
    p[k] = v === undefined ? null : v;
  }
  if (label === "Job") p.afterJobId = (obj as Job).payload.afterJobId ?? null;
  return p;
}

const parse = <T>(doc: unknown): T => JSON.parse(String(doc)) as T;

/** Escape a token for Lucene query syntax. */
function luceneEscape(t: string): string {
  return t.replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, "\\$&");
}

/**
 * Neo4j adapter. Every domain node carries `:Item` plus its own label, a unique `id`, `projectId`,
 * the full object as JSON in `doc`, and the scalars it is filtered by. Links are real relationships
 * between `:Item` nodes. Vectors live on Segment nodes, one property and one index per model+dims.
 */
export class Neo4jStore implements KnowledgeStore {
  private readonly driver: Driver;
  private readonly database: string;
  private readonly knownVectorIndexes = new Set<string>();

  constructor(private readonly opts: Neo4jOptions) {
    this.driver = neo4j.driver(opts.uri, neo4j.auth.basic(opts.user, opts.password), { disableLosslessIntegers: true });
    this.database = opts.database ?? "neo4j";
  }

  private session(): Session {
    return this.driver.session({ database: this.database });
  }

  private async read<T>(fn: (tx: ManagedTransaction) => Promise<T>): Promise<T> {
    const s = this.session();
    try {
      return await s.executeRead(fn);
    } finally {
      await s.close();
    }
  }

  private async write<T>(fn: (tx: ManagedTransaction) => Promise<T>): Promise<T> {
    const s = this.session();
    try {
      return await s.executeWrite(fn);
    } finally {
      await s.close();
    }
  }

  private async run(cypher: string, params: Record<string, unknown> = {}) {
    return this.write((tx) => tx.run(cypher, params));
  }

  async init(): Promise<void> {
    await this.driver.verifyConnectivity({ database: this.database });
    await this.run("CREATE CONSTRAINT item_id IF NOT EXISTS FOR (n:Item) REQUIRE n.id IS UNIQUE");
    for (const label of LABELS) await this.run(`CREATE INDEX ${label.toLowerCase()}_project IF NOT EXISTS FOR (n:${label}) ON (n.projectId)`);
    await this.run("CREATE INDEX apikey_hash IF NOT EXISTS FOR (n:ApiKey) ON (n.hash)");
    await this.run("CREATE INDEX artifact_ext IF NOT EXISTS FOR (n:Artifact) ON (n.sourceId, n.externalId)");
    await this.run("CREATE INDEX segment_artifact IF NOT EXISTS FOR (n:Segment) ON (n.artifactId)");
    await this.run("CREATE INDEX segment_source IF NOT EXISTS FOR (n:Segment) ON (n.sourceId)");
    await this.run("CREATE INDEX coderef_key IF NOT EXISTS FOR (n:CodeRef) ON (n.symbolKey)");
    await this.run("CREATE INDEX claim_segment IF NOT EXISTS FOR (n:Claim) ON (n.segmentId)");
    await this.run("CREATE INDEX verification_target IF NOT EXISTS FOR (n:Verification) ON (n.targetId)");
    await this.run("CREATE INDEX job_state IF NOT EXISTS FOR (n:Job) ON (n.state)");
    await this.run("CREATE CONSTRAINT site_cooldown IF NOT EXISTS FOR (n:SiteCooldown) REQUIRE n.site IS UNIQUE");
    await this.run("CREATE FULLTEXT INDEX segment_text IF NOT EXISTS FOR (n:Segment) ON EACH [n.text]");
    await this.run("CALL db.awaitIndexes(120)");
    const res = await this.read((tx) => tx.run("SHOW VECTOR INDEXES YIELD name RETURN name"));
    for (const r of res.records) this.knownVectorIndexes.add(r.get("name") as string);
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  // --- generic helpers ---------------------------------------------------------------

  private async upsert(label: Label, objs: Array<{ id: string; projectId?: string }>): Promise<void> {
    if (objs.length === 0) return;
    const rows = objs.map((o) => props(label, o));
    for (let i = 0; i < rows.length; i += 500) {
      await this.run(`UNWIND $rows AS row MERGE (n:Item {id: row.id}) SET n:${label} SET n += row`, { rows: rows.slice(i, i + 500) });
    }
  }

  private async getOne<T>(label: Label, id: string): Promise<T | undefined> {
    const r = await this.read((tx) => tx.run(`MATCH (n:${label} {id: $id}) RETURN n.doc AS doc`, { id }));
    const rec = r.records[0];
    return rec ? parse<T>(rec.get("doc")) : undefined;
  }

  private async getMany<T>(label: Label, where: string, params: Record<string, unknown>, tail = ""): Promise<T[]> {
    const r = await this.read((tx) => tx.run(`MATCH (n:${label}) WHERE ${where} RETURN n.doc AS doc ${tail}`, params));
    return r.records.map((x) => parse<T>(x.get("doc")));
  }

  // --- hierarchy -------------------------------------------------------------------------

  upsertOrganization(org: Organization) {
    return this.upsert("Organization", [org]);
  }
  listOrganizations() {
    return this.getMany<Organization>("Organization", "true", {});
  }
  async deleteOrganization(id: string) {
    await this.run("MATCH (n:Organization {id: $id}) DETACH DELETE n", { id });
  }
  upsertProject(p: Project) {
    return this.upsert("Project", [p]);
  }
  getProject(id: string) {
    return this.getOne<Project>("Project", id);
  }
  listProjects(organizationId?: string) {
    return this.getMany<Project>("Project", "$org IS NULL OR n.organizationId = $org", { org: organizationId ?? null });
  }

  // --- secrets and keys --------------------------------------------------------------

  putCredential(c: Credential) {
    return this.upsert("Credential", [c]);
  }
  getCredential(id: string) {
    return this.getOne<Credential>("Credential", id);
  }
  async deleteCredential(id: string) {
    await this.run("MATCH (n:Credential {id: $id}) DETACH DELETE n", { id });
  }
  listCredentials(projectId: string) {
    return this.getMany<Credential>("Credential", "n.projectId = $p", { p: projectId });
  }
  putApiKey(k: ApiKey) {
    return this.upsert("ApiKey", [k]);
  }
  async findApiKeyByHash(hash: string) {
    return (await this.getMany<ApiKey>("ApiKey", "n.hash = $hash", { hash }))[0];
  }
  listApiKeys(projectId: string) {
    return this.getMany<ApiKey>("ApiKey", "n.projectId = $p", { p: projectId });
  }
  async touchApiKey(id: string, at: Instant) {
    const k = await this.getOne<ApiKey>("ApiKey", id);
    if (k) await this.putApiKey({ ...k, lastUsedAt: at });
  }

  // --- sources and artifacts -------------------------------------------------------------

  upsertSource(s: Source) {
    return this.upsert("Source", [s]);
  }
  async replaceSourceIfCurrent(expected: Source, next: Source) {
    if (expected.id !== next.id) return false;
    return this.write(async tx => {
      const result = await tx.run(`MATCH (n:Source {id: $id}) SET n._lock = true REMOVE n._lock
        WITH n WHERE n.doc = $expected SET n += $row RETURN n.id`,
        { id: expected.id, expected: props("Source", expected).doc, row: props("Source", next) });
      return result.records.length === 1;
    });
  }
  getSource(id: string) {
    return this.getOne<Source>("Source", id);
  }
  listSources(projectId: string) {
    return this.getMany<Source>("Source", "n.projectId = $p", { p: projectId });
  }
  async purgeSource(id: string) {
    return this.write(async (tx) => {
      const segs = await tx.run(
        `MATCH (s:Segment {sourceId: $id}) OPTIONAL MATCH (c:Claim {segmentId: s.id}) DETACH DELETE c WITH DISTINCT s DETACH DELETE s RETURN count(*) AS n`,
        { id },
      );
      const arts = await tx.run(`MATCH (a:Artifact {sourceId: $id}) DETACH DELETE a RETURN count(*) AS n`, { id });
      await tx.run(`MATCH (s:Source {id: $id}) DETACH DELETE s`, { id });
      return { artifacts: Number(arts.records[0]?.get("n") ?? 0), segments: Number(segs.records[0]?.get("n") ?? 0) };
    });
  }
  async publishRevision({ source, previous, artifact, segments, retired, links, embeddings }: ArtifactRevision) {
    if (source.projectId !== artifact.projectId || artifact.sourceId !== source.id || previous.id !== artifact.id) return false;
    const prop = embeddings?.records.length ? await this.ensureVectorIndex(embeddings.model, embeddings.dimensions) : undefined;
    return this.write(async tx => {
      const locked = await tx.run(`MATCH (s:Source {id: $sourceId}) SET s._lock = true REMOVE s._lock
        WITH s MATCH (a:Artifact {id: $id}) SET a._lock = true REMOVE a._lock
        RETURN s.doc AS source, a.doc AS artifact`, { sourceId: source.id, id: artifact.id });
      const row = locked.records[0];
      if (!row || row.get("artifact") !== props("Artifact", previous).doc) return false;
      const current = parse<Source>(row.get("source"));
      if (current.scopeGeneration !== source.scopeGeneration || current.credentialId !== source.credentialId || current.projectId !== source.projectId) return false;
      await tx.run(`MATCH (a:Artifact {id: $id}) SET a += $row`, { id: artifact.id, row: props("Artifact", artifact) });
      const changes = [...segments, ...retired];
      for (let offset = 0; offset < changes.length; offset += 500) {
        const batch = changes.slice(offset, offset + 500);
        const currentSegments = await tx.run(`MATCH (n:Segment) WHERE n.id IN $ids SET n._lock = true REMOVE n._lock
          RETURN n.id AS id, n.doc AS doc`, { ids: batch.map(segment => segment.id) });
        const byId = new Map(currentSegments.records.map(record => [String(record.get("id")), parse<Segment>(record.get("doc"))]));
        const rows = batch.map(segment => props("Segment", preserveAssessment(segment, byId.get(segment.id))));
        await tx.run(`UNWIND $rows AS row MERGE (n:Item {id: row.id}) SET n:Segment SET n += row`, { rows });
      }
      if (prop && embeddings) {
        const ids = new Set(segments.map(segment => segment.id));
        if (embeddings.records.some(record => !ids.has(record.segmentId) || record.vector.length !== embeddings.dimensions)) throw new Error("Invalid revision vector");
        for (let offset = 0; offset < embeddings.records.length; offset += 500) {
          await tx.run(`UNWIND $rows AS row MATCH (n:Segment {id: row.segmentId}) CALL db.create.setNodeVectorProperty(n, '${prop}', row.vector)`,
            { rows: embeddings.records.slice(offset, offset + 500) });
        }
      }
      await tx.run(`MATCH (s:Segment)-[r:NEXT]->() WHERE s.id IN $ids DELETE r`, { ids: segments.map(segment => segment.id) });
      if (artifact.status === "live" && !artifact.metadata?.ingestPending) {
        await tx.run(`MATCH (a:Artifact {id: $id})-[r:LINKS_TO|REFERENCES_TICKET|DESCRIBES]->() DELETE r`, { id: artifact.id });
      }
      await this.upsertLinks(links, tx);
      return true;
    });
  }
  upsertArtifact(a: Artifact) {
    return this.upsert("Artifact", [a]);
  }
  getArtifact(id: string) {
    return this.getOne<Artifact>("Artifact", id);
  }
  async getArtifacts(ids: string[]) {
    return ids.length ? this.getMany<Artifact>("Artifact", "n.id IN $ids", { ids }) : [];
  }
  async findArtifact(projectId: string, sourceId: string, externalId: string) {
    return (
      await this.getMany<Artifact>("Artifact", "n.sourceId = $s AND n.externalId = $e AND n.projectId = $p", { p: projectId, s: sourceId, e: externalId })
    )[0];
  }
  async findIdsByPrefix(projectId: string, kind: IdPrefixKind, prefix: string, limit = 2) {
    // The item_id constraint's index serves STARTS WITH, so this stays a range seek however big the project.
    const r = await this.read((tx) =>
      tx.run(`MATCH (n:Item) WHERE n.id STARTS WITH $pre AND n:${kind} AND n.projectId = $p RETURN n.id AS id ORDER BY n.id LIMIT $lim`, {
        pre: prefix, p: projectId, lim: neo4j.int(limit),
      }),
    );
    return r.records.map((x) => x.get("id") as string);
  }
  listArtifacts(projectId: string, f: ArtifactFilter = {}) {
    return this.getMany<Artifact>(
      "Artifact",
      `n.projectId = $p AND ($src IS NULL OR n.sourceId = $src) AND ($kinds IS NULL OR n.kind IN $kinds)
       AND ($repo IS NULL OR n.repo = $repo) AND ($all OR n.status = 'live')`,
      { p: projectId, src: f.sourceId ?? null, kinds: f.kinds?.length ? f.kinds : null, repo: f.repo ?? null, all: !!f.includeDeleted, off: neo4j.int(f.offset ?? 0), lim: neo4j.int(f.limit ?? 1_000_000) },
      "ORDER BY n.id SKIP $off LIMIT $lim",
    );
  }

  // --- segments ---------------------------------------------------------------------------

  upsertSegments(segments: Segment[]) {
    return this.upsert("Segment", segments);
  }
  async getSegments(ids: string[]) {
    if (ids.length === 0) return [];
    const got = await this.getMany<Segment>("Segment", "n.id IN $ids", { ids });
    const byId = new Map(got.map((s) => [s.id, s]));
    return ids.map((id) => byId.get(id)).filter((s): s is Segment => !!s);
  }
  listSegmentsByArtifact(artifactId: string, includeRetracted = false) {
    return this.getMany<Segment>("Segment", "n.artifactId = $a AND ($all OR n.recordEnd = $forever)", { a: artifactId, all: includeRetracted, forever: FOREVER }, "ORDER BY n.ordinal");
  }
  async listSegments(projectId: string, f: SegmentFilter & { limit?: number; offset?: number } = {}) {
    const all = await this.getMany<Segment>(
      "Segment",
      `n.projectId = $p AND ($kinds IS NULL OR n.kind IN $kinds) AND ($repos IS NULL OR n.repo IN $repos)
       AND ($srcs IS NULL OR n.sourceId IN $srcs) AND ($arts IS NULL OR n.artifactId IN $arts)`,
      {
        p: projectId,
        kinds: f.kinds?.length ? f.kinds : null,
        repos: f.repos?.length ? f.repos : null,
        srcs: f.sourceIds?.length ? f.sourceIds : null,
        arts: f.artifactIds?.length ? f.artifactIds : null,
      },
      "ORDER BY n.id",
    );
    const filtered = all.filter((s) => segmentMatches(s, f));
    const off = f.offset ?? 0;
    return filtered.slice(off, f.limit ? off + f.limit : undefined);
  }
  async patchSegments(ids: string[], patch: SegmentPatch) {
    if (ids.length === 0) return;
    await this.write(async tx => {
      const locked = await tx.run(`MATCH (n:Segment) WHERE n.id IN $ids SET n._lock = true REMOVE n._lock RETURN n.doc AS doc`, { ids });
      const rows = locked.records.map(record => props("Segment", { ...parse<Segment>(record.get("doc")), ...patch }));
      await tx.run(`UNWIND $rows AS row MATCH (n:Segment {id: row.id}) SET n += row`, { rows });
    });
  }
  async countSegments(projectId: string) {
    const r = await this.read((tx) => tx.run("MATCH (n:Segment {projectId: $p}) RETURN count(n) AS c", { p: projectId }));
    return Number(r.records[0]?.get("c") ?? 0);
  }
  async countBySource(projectId: string) {
    const out: Record<string, { artifacts: number; segments: number }> = {};
    const [arts, segs] = await Promise.all([
      this.read((tx) => tx.run("MATCH (n:Artifact {projectId: $p}) RETURN n.sourceId AS s, count(n) AS c", { p: projectId })),
      this.read((tx) => tx.run("MATCH (n:Segment {projectId: $p}) RETURN n.sourceId AS s, count(n) AS c", { p: projectId })),
    ]);
    for (const r of arts.records) (out[String(r.get("s"))] ??= { artifacts: 0, segments: 0 }).artifacts = Number(r.get("c"));
    for (const r of segs.records) (out[String(r.get("s"))] ??= { artifacts: 0, segments: 0 }).segments = Number(r.get("c"));
    return out;
  }

  async sourceBreakdown(projectId: string, sourceId: string) {
    const [arts, segs] = await Promise.all([
      this.read((tx) => tx.run("MATCH (n:Artifact {projectId: $p, sourceId: $s}) RETURN n.kind AS k, count(n) AS c", { p: projectId, s: sourceId })),
      this.read((tx) => tx.run("MATCH (n:Segment {projectId: $p, sourceId: $s}) RETURN n.modality AS k, count(n) AS c", { p: projectId, s: sourceId })),
    ]);
    const tally = (rs: typeof arts.records) => Object.fromEntries(rs.map((r) => [String(r.get("k")), Number(r.get("c"))]));
    return { kinds: tally(arts.records), modalities: tally(segs.records) };
  }

  private async ensureVectorIndex(model: string, dimensions: number): Promise<string> {
    const name = vectorIndexName(model, dimensions);
    if (this.knownVectorIndexes.has(name)) return name;
    const quant = this.opts.quantization ?? true;
    await this.run(
      `CREATE VECTOR INDEX ${name} IF NOT EXISTS FOR (n:Segment) ON n.${name}
       OPTIONS {indexConfig: {\`vector.dimensions\`: ${Math.trunc(dimensions)}, \`vector.similarity_function\`: 'cosine'${quant ? ", `vector.quantization.enabled`: true" : ""}}}`,
    );
    await this.run("CALL db.awaitIndexes(120)");
    await this.run("MERGE (m:EmbeddingModel {index: $n}) SET m.model = $model, m.dimensions = $d", { n: name, model, d: dimensions });
    this.knownVectorIndexes.add(name);
    return name;
  }

  async setEmbeddings(model: string, dimensions: number, records: EmbeddingRecord[]) {
    if (records.length === 0) return;
    for (const r of records) if (r.vector.length !== dimensions) throw new Error(`vector has ${r.vector.length} dims, expected ${dimensions}`);
    const prop = await this.ensureVectorIndex(model, dimensions);
    for (let i = 0; i < records.length; i += 500) {
      await this.run(
        `UNWIND $rows AS row MATCH (n:Segment {id: row.segmentId}) CALL db.create.setNodeVectorProperty(n, '${prop}', row.vector)`,
        { rows: records.slice(i, i + 500) },
      );
    }
  }

  async segmentsMissingEmbedding(projectId: string, model: string, dimensions: number, limit: number) {
    const prop = vectorIndexName(model, dimensions);
    const r = await this.read((tx) =>
      tx.run(`MATCH (n:Segment {projectId: $p}) WHERE n.${prop} IS NULL AND n.recordEnd = $forever RETURN n.id AS id LIMIT $lim`, {
        p: projectId,
        forever: FOREVER,
        lim: neo4j.int(limit),
      }),
    );
    return r.records.map((x) => x.get("id") as string);
  }

  async vectorSearch(projectId: string, model: string, dimensions: number, vector: number[], k: number, filter?: SegmentFilter) {
    const name = vectorIndexName(model, dimensions);
    if (!this.knownVectorIndexes.has(name)) return [];
    // Over-fetch, then apply the shared filter semantics in TypeScript.
    const fetch = Math.min(10_000, Math.max(k * 8, 100));
    const r = await this.read((tx) =>
      tx.run(
        `CALL db.index.vector.queryNodes($index, $fetch, $vec) YIELD node, score
         WHERE node.projectId = $p RETURN node.doc AS doc, score`,
        { index: name, fetch: neo4j.int(fetch), vec: vector, p: projectId },
      ),
    );
    const out: ScoredId[] = [];
    for (const rec of r.records) {
      const s = parse<Segment>(rec.get("doc"));
      if (segmentMatches(s, filter)) out.push({ id: s.id, score: rec.get("score") as number });
      if (out.length >= k) break;
    }
    return out;
  }

  async textSearch(projectId: string, query: string, k: number, filter?: SegmentFilter) {
    const toks = [...new Set(tokenize(query))].map(luceneEscape).filter(Boolean);
    if (toks.length === 0) return [];
    const r = await this.read((tx) =>
      tx.run(
        `CALL db.index.fulltext.queryNodes('segment_text', $q, {limit: $fetch}) YIELD node, score
         WHERE node.projectId = $p RETURN node.doc AS doc, score`,
        { q: toks.join(" OR "), fetch: neo4j.int(Math.max(k * 8, 100)), p: projectId },
      ),
    );
    const out: ScoredId[] = [];
    for (const rec of r.records) {
      const s = parse<Segment>(rec.get("doc"));
      if (segmentMatches(s, filter)) out.push({ id: s.id, score: rec.get("score") as number });
      if (out.length >= k) break;
    }
    return out;
  }

  // --- entities and code ---------------------------------------------------------------

  upsertEntities(entities: Entity[]) {
    return this.upsert("Entity", entities);
  }
  listEntities(projectId: string, kinds?: Entity["kind"][]) {
    return this.getMany<Entity>("Entity", "n.projectId = $p AND ($k IS NULL OR n.kind IN $k)", { p: projectId, k: kinds?.length ? kinds : null });
  }
  upsertCodeRefs(refs: CodeRef[]) {
    return this.upsert("CodeRef", refs);
  }
  async getCodeRef(projectId: string, symbolKey: string) {
    return (await this.getMany<CodeRef>("CodeRef", "n.projectId = $p AND n.symbolKey = $k", { p: projectId, k: symbolKey }))[0];
  }
  listCodeRefs(projectId: string, repo?: string) {
    return this.getMany<CodeRef>("CodeRef", "n.projectId = $p AND ($r IS NULL OR n.repo = $r)", { p: projectId, r: repo ?? null });
  }

  // --- links ----------------------------------------------------------------------------

  async upsertLinks(links: Link[], tx?: ManagedTransaction) {
    const execute = (query: string, params: Record<string, unknown>) => tx ? tx.run(query, params) : this.run(query, params);
    const byType = new Map<LinkType, Link[]>();
    for (const l of links) {
      if (!LINK_TYPES.has(l.type)) throw new Error(`unknown link type ${l.type}`);
      byType.set(l.type, [...(byType.get(l.type) ?? []), l]);
    }
    for (const [type, ls] of byType) {
      const rows = ls.map((l) => ({ id: l.id, from: l.from, to: l.to, doc: JSON.stringify(l), method: l.method, projectId: l.projectId }));
      for (let i = 0; i < rows.length; i += 500) {
        await execute(
          `UNWIND $rows AS row
           MATCH (a:Item {id: row.from}) MATCH (b:Item {id: row.to})
           MERGE (a)-[r:${type} {id: row.id}]->(b)
           WITH r, row, CASE WHEN r.doc IS NOT NULL AND r.doc CONTAINS '"rejected":true' THEN true ELSE false END AS wasRejected
           SET r.method = row.method, r.projectId = row.projectId,
               r.doc = CASE WHEN wasRejected THEN replace(row.doc, '}', ',"rejected":true}') ELSE row.doc END`,
          { rows: rows.slice(i, i + 500) },
        );
      }
    }
  }
  private async links(direction: "from" | "to", ids: string[], types?: LinkType[]) {
    if (ids.length === 0) return [];
    const pattern = direction === "from" ? "(a:Item)-[r]->(b:Item)" : "(b:Item)<-[r]-(a:Item)";
    const where = direction === "from" ? "a.id IN $ids" : "b.id IN $ids";
    const r = await this.read((tx) =>
      tx.run(`MATCH ${pattern} WHERE ${where} AND ($types IS NULL OR type(r) IN $types) AND r.doc IS NOT NULL RETURN r.doc AS doc`, {
        ids,
        types: types?.length ? types : null,
      }),
    );
    return r.records.map((x) => parse<Link>(x.get("doc")));
  }
  linksFrom(ids: string[], types?: LinkType[]) {
    return this.links("from", ids, types);
  }
  linksTo(ids: string[], types?: LinkType[]) {
    return this.links("to", ids, types);
  }
  async setLinkRejected(id: string, rejected: boolean) {
    const r = await this.read((tx) => tx.run("MATCH ()-[r {id: $id}]->() RETURN r.doc AS doc", { id }));
    const rec = r.records[0];
    if (!rec) return;
    const l = parse<Link>(rec.get("doc"));
    l.rejected = rejected;
    await this.run("MATCH ()-[r {id: $id}]->() SET r.doc = $doc", { id, doc: JSON.stringify(l) });
  }
  async deleteLinksFrom(fromIds: string[], types: LinkType[], methods?: Link["method"][]) {
    if (fromIds.length === 0) return;
    await this.run(
      `MATCH (a:Item)-[r]->() WHERE a.id IN $ids AND type(r) IN $types AND ($methods IS NULL OR r.method IN $methods)
       AND NOT r.doc CONTAINS '"rejected":true' DELETE r`,
      { ids: fromIds, types, methods: methods?.length ? methods : null },
    );
  }

  // --- ledger --------------------------------------------------------------------------

  upsertDecision(d: Decision) {
    return this.upsert("Decision", [d]);
  }
  getDecision(id: string) {
    return this.getOne<Decision>("Decision", id);
  }
  async listDecisions(projectId: string, f?: DecisionFilter) {
    const all = await this.getMany<Decision>("Decision", "n.projectId = $p", { p: projectId }, "ORDER BY n.decidedAt DESC");
    return all.filter((d) => decisionMatches(d, f)).slice(0, f?.limit);
  }
  upsertClaims(claims: Claim[]) {
    return this.upsert("Claim", claims);
  }
  listClaims(projectId: string, segmentIds?: string[]) {
    return this.getMany<Claim>("Claim", "n.projectId = $p AND ($s IS NULL OR n.segmentId IN $s)", { p: projectId, s: segmentIds ?? null });
  }
  putVerification(v: Verification) {
    return this.upsert("Verification", [v]);
  }
  async latestVerification(targetId: string) {
    return (await this.getMany<Verification>("Verification", "n.targetId = $t", { t: targetId }, "ORDER BY n.at DESC LIMIT 1"))[0];
  }
  async replaceConventions(projectId: string, repo: string | undefined, kind: Convention["kind"], conventions: Convention[]) {
    await this.run(
      `MATCH (n:Convention {projectId: $p, kind: $k}) WHERE ((n.repo IS NULL AND $r IS NULL) OR n.repo = $r) AND n.confirmed = false AND coalesce(n.rejected, false) = false DETACH DELETE n`,
      { p: projectId, k: kind, r: repo ?? null },
    );
    const reviewed = new Set((await this.getMany<Convention>("Convention", "n.projectId = $p AND (n.confirmed = true OR n.rejected = true)", { p: projectId })).map((c) => c.id));
    await this.upsert("Convention", conventions.filter((c) => !reviewed.has(c.id)));
  }
  async reviewConvention(id: string, review: ConventionReview) {
    const c = await this.getOne<Convention>("Convention", id);
    if (!c) return undefined;
    const next = { ...c, ...review };
    await this.upsert("Convention", [next]);
    return next;
  }
  listConventions(projectId: string, repo?: string) {
    return this.getMany<Convention>("Convention", "n.projectId = $p AND ($r IS NULL OR n.repo = $r)", { p: projectId, r: repo ?? null });
  }

  // --- jobs ----------------------------------------------------------------------------

  enqueueJob(job: Job) {
    return this.upsert("Job", [job]);
  }
  // Every job write below takes the node's write lock first (`SET n._lock ... REMOVE n._lock`) and
  // only then checks state and claim, so two processes can never both claim, finish or reclaim the
  // same job: the second one re-reads the committed values after the first one's commit.
  async claimJob(o: { heavyAllowed: boolean; kinds?: Job["kind"][]; at?: Instant }) {
    const at = o.at ?? new Date().toISOString();
    // Another process can take the picked job between match and lock; then pick again.
    for (let tries = 0; tries < 5; tries++) {
      const claimed = await this.write(async (tx) => {
        const claimId = newId("claim");
        const r = await tx.run(
          `MATCH (n:Job {state: 'queued'}) WHERE (n.notBefore IS NULL OR n.notBefore <= $at)
             AND ($heavy OR n.heavy = false) AND ($kinds IS NULL OR n.kind IN $kinds)
             AND (n.afterJobId IS NULL OR NOT EXISTS { MATCH (prior:Job) WHERE prior.id = n.afterJobId AND prior.state IN ['queued', 'running'] })
           WITH n ORDER BY n.priority ASC, n.createdAt ASC LIMIT 1
           SET n._lock = true REMOVE n._lock
           WITH n, n.state = 'queued' AS free
           FOREACH (_ IN CASE WHEN free THEN [1] ELSE [] END |
             SET n.state = 'running', n.claimId = $claimId, n.heartbeatAt = $at, n.notBefore = null)
           RETURN n.doc AS doc, free`,
          { at, claimId, heavy: o.heavyAllowed, kinds: o.kinds?.length ? o.kinds : null },
        );
        const rec = r.records[0];
        if (!rec) return null;
        if (!rec.get("free")) return "lost" as const;
        const { notBefore: _n, ...rest } = parse<Job>(rec.get("doc"));
        const job: Job = { ...rest, state: "running", startedAt: at, heartbeatAt: at, claimId, attempts: rest.attempts + 1 };
        await tx.run("MATCH (n:Job {id: $id}) SET n.doc = $doc", { id: job.id, doc: JSON.stringify(job) });
        return job;
      });
      if (claimed === null) return undefined;
      if (claimed !== "lost") return claimed;
    }
    return undefined;
  }
  async siteCooldown(site: string, extendUntil?: Instant): Promise<Instant | undefined> {
    if (!extendUntil) return this.read(async (tx) => {
      const result = await tx.run("MATCH (n:SiteCooldown {site: $site}) RETURN n.until AS deadline", { site });
      return result.records[0]?.get("deadline") as Instant | undefined;
    });
    return this.write(async (tx) => {
      const result = await tx.run(`MERGE (n:SiteCooldown {site: $site}) SET n._lock = true REMOVE n._lock
        SET n.until = CASE WHEN n.until > $until THEN n.until ELSE $until END RETURN n.until AS deadline`, { site, until: extendUntil });
      return result.records[0]!.get("deadline") as Instant;
    });
  }
  async deferJob(id: string, claimId: string, notBefore: Instant) {
    return this.write(async (tx) => {
      const result = await tx.run("MATCH (n:Job {id: $id}) SET n._lock = true REMOVE n._lock RETURN n.doc AS doc", { id });
      if (!result.records[0]) return false;
      const job = parse<Job>(result.records[0].get("doc"));
      if (job.state !== "running" || job.claimId !== claimId) return false;
      const { claimId: _claim, startedAt: _start, heartbeatAt: _beat, ...rest } = job;
      const next: Job = { ...rest, state: "queued", notBefore, attempts: Math.max(0, job.attempts - 1) };
      await tx.run("MATCH (n:Job {id: $id}) SET n += $row REMOVE n.claimId, n.heartbeatAt", { id, row: props("Job", next) });
      return true;
    });
  }
  async finishJob(id: string, state: "done" | "failed" | "cancelled", error?: string, claimId?: string) {
    return this.write(async (tx) => {
      const r = await tx.run("MATCH (n:Job {id: $id}) SET n._lock = true REMOVE n._lock RETURN n.doc AS doc", { id });
      const rec = r.records[0];
      if (!rec) return false;
      const j = parse<Job>(rec.get("doc"));
      if (claimId !== undefined && (j.claimId !== claimId || j.state !== "running")) return false;
      const next: Job = { ...j, state, finishedAt: new Date().toISOString(), ...(error ? { error } : {}) };
      await tx.run("MATCH (n:Job {id: $id}) SET n += $row", { id, row: props("Job", next) });
      return true;
    });
  }
  async heartbeatJobs(claims: Array<{ id: string; claimId: string }>, at?: Instant) {
    if (!claims.length) return [];
    const when = at ?? new Date().toISOString();
    return this.write(async (tx) => {
      const r = await tx.run(
        `UNWIND $claims AS c MATCH (n:Job {id: c.id}) SET n._lock = true REMOVE n._lock
         WITH n, c WHERE n.state = 'running' AND n.claimId = c.claimId
         SET n.heartbeatAt = $at RETURN n.doc AS doc`,
        { claims, at: when },
      );
      const rows = r.records.map((rec) => {
        const job: Job = { ...parse<Job>(rec.get("doc")), heartbeatAt: when };
        return { id: job.id, doc: JSON.stringify(job) };
      });
      if (rows.length) await tx.run("UNWIND $rows AS row MATCH (n:Job {id: row.id}) SET n.doc = row.doc", { rows });
      return rows.map((x) => x.id);
    });
  }
  async reclaimStaleJobs(o: { staleBefore: Instant; policy: JobRetryPolicy; at?: Instant }) {
    const at = o.at ?? new Date().toISOString();
    return this.write(async (tx) => {
      const r = await tx.run(
        `MATCH (n:Job {state: 'running'}) WHERE n.heartbeatAt IS NULL OR n.heartbeatAt < $before
         SET n._lock = true REMOVE n._lock
         WITH n WHERE n.state = 'running' AND (n.heartbeatAt IS NULL OR n.heartbeatAt < $before)
         RETURN n.doc AS doc`,
        { before: o.staleBefore },
      );
      const out = r.records
        .map((rec) => parse<Job>(rec.get("doc")))
        .filter((j) => isStaleRunningJob(j, o.staleBefore))
        .map((j) => reclaimedJob(j, o.policy, at));
      if (out.length) await tx.run("UNWIND $rows AS row MATCH (n:Job {id: row.id}) SET n += row", { rows: out.map((j) => props("Job", j)) });
      return out;
    });
  }
  listJobs(projectId: string, states?: Job["state"][]) {
    return this.getMany<Job>("Job", "n.projectId = $p AND ($s IS NULL OR n.state IN $s)", { p: projectId, s: states?.length ? states : null });
  }
  getJob(id: string) {
    return this.getOne<Job>("Job", id);
  }
  // Both take the job's write lock before checking its state, like claimJob, so a cancel can never
  // land on a job a runner claimed in the same moment.
  async cancelQueuedJob(id: string, at?: Instant) {
    return this.write(async (tx) => {
      const r = await tx.run("MATCH (n:Job {id: $id}) SET n._lock = true REMOVE n._lock RETURN n.doc AS doc", { id });
      const rec = r.records[0];
      if (!rec) return false;
      const j = parse<Job>(rec.get("doc"));
      if (j.state !== "queued") return false;
      await tx.run("MATCH (n:Job {id: $id}) SET n += $row", { id, row: props("Job", cancelledJob(j, at ?? new Date().toISOString())) });
      return true;
    });
  }
  async retryJob(id: string, _at?: Instant) {
    return this.write(async (tx) => {
      const r = await tx.run("MATCH (n:Job {id: $id}) SET n._lock = true REMOVE n._lock RETURN n.doc AS doc", { id });
      const rec = r.records[0];
      if (!rec) return undefined;
      const j = parse<Job>(rec.get("doc"));
      if (j.state !== "failed" && j.state !== "cancelled") return undefined;
      const next = retriedJob(j);
      await tx.run("MATCH (n:Job {id: $id}) SET n += $row", { id, row: props("Job", next) });
      return next;
    });
  }

  // --- logs ---------------------------------------------------------------------------

  logQuery(q: QueryLog) {
    return this.upsert("QueryLog", [q]);
  }
  async updateQueryFeedback(id: string, helpful: string[], unhelpful: string[]) {
    const q = await this.getOne<QueryLog>("QueryLog", id);
    if (!q) return;
    await this.logQuery({
      ...q,
      helpful: [...new Set([...(q.helpful ?? []), ...helpful])],
      unhelpful: [...new Set([...(q.unhelpful ?? []), ...unhelpful])],
    });
  }
  listQueryLogs(projectId: string, limit = 1000) {
    return this.getMany<QueryLog>("QueryLog", "n.projectId = $p", { p: projectId, lim: neo4j.int(limit) }, "ORDER BY n.at DESC LIMIT $lim");
  }

  // --- snapshots ------------------------------------------------------------------------

  async *exportProject(projectId: string): AsyncIterable<SnapshotRecord> {
    const project = await this.getProject(projectId);
    if (!project) return;
    yield { type: "project", data: project };
    for (const s of await this.listSources(projectId)) yield { type: "source", data: { ...s, credentialId: undefined } };
    const page = async function* <T>(self: Neo4jStore, label: Label): AsyncIterable<T> {
      let skip = 0;
      for (;;) {
        const rows = await self.getMany<T>(label, "n.projectId = $p", { p: projectId, skip: neo4j.int(skip) }, "ORDER BY n.id SKIP $skip LIMIT 2000");
        if (rows.length === 0) return;
        yield* rows;
        skip += rows.length;
      }
    };
    for await (const a of page<Artifact>(this, "Artifact")) yield { type: "artifact", data: a };
    for await (const s of page<Segment>(this, "Segment")) yield { type: "segment", data: s };
    for await (const e of page<Entity>(this, "Entity")) yield { type: "entity", data: e };
    for await (const c of page<CodeRef>(this, "CodeRef")) yield { type: "coderef", data: c };
    for await (const d of page<Decision>(this, "Decision")) yield { type: "decision", data: d };
    for await (const c of page<Claim>(this, "Claim")) yield { type: "claim", data: c };
    for await (const v of page<Verification>(this, "Verification")) yield { type: "verification", data: v };
    for await (const c of page<Convention>(this, "Convention")) yield { type: "convention", data: c };
    const links = await this.read((tx) => tx.run("MATCH ()-[r]->() WHERE r.projectId = $p AND r.doc IS NOT NULL RETURN r.doc AS doc", { p: projectId }));
    for (const rec of links.records) yield { type: "link", data: parse<Link>(rec.get("doc")) };
    const idx = await this.read((tx) => tx.run("SHOW VECTOR INDEXES YIELD name, properties, options RETURN name, options"));
    for (const rec of idx.records) {
      const name = rec.get("name") as string;
      const options = rec.get("options") as { indexConfig?: Record<string, unknown> };
      const dims = Number(options.indexConfig?.["vector.dimensions"] ?? 0);
      const model = await this.modelForIndex(name);
      if (!model) continue;
      const vecs = await this.read((tx) =>
        tx.run(`MATCH (n:Segment {projectId: $p}) WHERE n.${name} IS NOT NULL RETURN n.id AS id, n.${name} AS v`, { p: projectId }),
      );
      for (const v of vecs.records) yield { type: "embedding", model, dimensions: dims, data: { segmentId: v.get("id") as string, vector: [...(v.get("v") as number[])] } };
    }
  }

  /** Index names are derived from model ids; we record the original id on a registry node. */
  private async modelForIndex(name: string): Promise<string | undefined> {
    const r = await this.read((tx) => tx.run("MATCH (m:EmbeddingModel {index: $n}) RETURN m.model AS model", { n: name }));
    return r.records[0]?.get("model") as string | undefined;
  }

  async importRecords(records: AsyncIterable<SnapshotRecord> | Iterable<SnapshotRecord>) {
    let n = 0;
    const buf = new Map<string, Array<{ id: string; projectId?: string }>>();
    const vecBuf = new Map<string, { model: string; dims: number; rows: EmbeddingRecord[] }>();
    const linkBuf: Link[] = [];
    const flush = async () => {
      for (const label of LABELS) {
        const rows = buf.get(label);
        if (rows?.length) await this.upsert(label, rows);
      }
      buf.clear();
      if (linkBuf.length) await this.upsertLinks(linkBuf.splice(0));
      for (const v of vecBuf.values()) await this.setEmbeddings(v.model, v.dims, v.rows);
      vecBuf.clear();
    };
    const label: Record<Exclude<SnapshotRecord["type"], "embedding" | "link">, Label> = {
      project: "Project", source: "Source", artifact: "Artifact", segment: "Segment", entity: "Entity", coderef: "CodeRef",
      decision: "Decision", claim: "Claim", verification: "Verification", convention: "Convention",
    };
    let pending = 0;
    for await (const r of records as AsyncIterable<SnapshotRecord>) {
      n++;
      pending++;
      if (r.type === "embedding") {
        const key = `${r.model}|${r.dimensions}`;
        const v = vecBuf.get(key) ?? { model: r.model, dims: r.dimensions, rows: [] };
        v.rows.push(r.data);
        vecBuf.set(key, v);
      } else if (r.type === "link") {
        // Links need both ends, so they are written after the nodes of the same batch.
        linkBuf.push(r.data);
      } else {
        const l = label[r.type];
        buf.set(l, [...(buf.get(l) ?? []), r.data]);
      }
      if (pending >= 2000 && r.type !== "link") {
        await flush();
        pending = 0;
      }
    }
    await flush();
    return n;
  }

  async deleteProject(projectId: string) {
    for (;;) {
      const r = await this.run("MATCH (n:Item {projectId: $p}) WITH n LIMIT 5000 DETACH DELETE n RETURN count(*) AS c", { p: projectId });
      if (Number(r.records[0]?.get("c") ?? 0) === 0) break;
    }
    await this.run("MATCH (n:Project {id: $p}) DETACH DELETE n", { p: projectId });
  }
}
