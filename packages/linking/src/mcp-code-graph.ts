import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { repoNameFromUrl, symbolKeyFromNodeId } from "@kg/core";
import type { CodeGraph, CodeRelation, CodeSymbol } from "./code-graph.js";
import { codeSymbol } from "./code-graph.js";

/** Minimal tool-calling surface, so the adapter can be tested without a server. */
export interface ToolCaller {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  close?(): Promise<void>;
}

/** MCP client over Streamable HTTP with a bearer key. */
export class McpToolCaller implements ToolCaller {
  private client?: Client;
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
  ) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const client = new Client({ name: "knowledge-layer", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: { Authorization: `Bearer ${this.apiKey}` } },
    });
    await client.connect(transport);
    this.client = client;
    return client;
  }

  async call(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const client = await this.connect();
    const res = await client.callTool({ name: tool, arguments: args });
    if (res.isError) throw new Error(`${tool} failed: ${JSON.stringify(res.content).slice(0, 300)}`);
    if (res.structuredContent) return res.structuredContent;
    const content = res.content as Array<{ type: string; text?: string }> | undefined;
    const text = content?.find((c) => c.type === "text")?.text;
    if (text === undefined) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async close(): Promise<void> {
    await this.client?.close();
    this.client = undefined;
  }
}

interface Rows {
  rows: Array<Record<string, unknown>>;
  truncated?: boolean;
}

const PAGE = 200; // the code graph's query_graph returns at most 200 rows per call

function repoName(repoUrl: string | undefined, fallback: string): string {
  if (!repoUrl) return fallback;
  return repoNameFromUrl(repoUrl);
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

/**
 * Reads symbols from a paired code-graph project over its MCP server, using its read-only
 * `query_graph` tool (Cypher filtered by `$jobIds`, 200 rows per call, paged with SKIP/LIMIT).
 *
 * Labels and properties follow the code graph's schema: `RepositoryNode {repoUrl, commitHash}`,
 * `ClassNode {fullyQualifiedName, className, lineStart, lineEnd}`, `MethodNode {fullyQualifiedName,
 * methodName, parameters, lineStart, lineEnd}`, `ConfigPropertyNode {propertyKey, filePath}`. Node ids
 * are `{jobId}::{kind}::...`; one job is one repository scan.
 */
export class McpCodeGraph implements CodeGraph {
  readonly name = "code-graph-mcp";
  private repoByJob?: Map<string, { repo: string; commit?: string }>;

  /**
   * `relations`: one read-only Cypher query per relation, from the code-graph pack. Each gets
   * `$nodeIds` (subject node ids, classes and methods) and `$jobIds`, and returns rows with `id`
   * (a node id, turned into a symbol key) or `name` (a topic, config key or "METHOD /path").
   */
  constructor(
    private readonly caller: ToolCaller,
    private readonly relations: Partial<Record<CodeRelation, string>> = {},
  ) {}

  async relationKinds(): Promise<CodeRelation[]> {
    return Object.keys(this.relations) as CodeRelation[];
  }

  async related(subjectKeys: string[], predicate: CodeRelation): Promise<string[]> {
    const cypher = this.relations[predicate];
    if (!cypher || !subjectKeys.length) return [];
    const jobs = await this.jobs();
    const nodeIds: string[] = [];
    for (const key of subjectKeys) {
      const [repo, ...rest] = key.split("::");
      for (const [job, v] of jobs) if (v.repo === repo) nodeIds.push(`${job}::${rest.join("::")}`);
    }
    const out = new Set<string>();
    for (let skip = 0; ; skip += PAGE) {
      const r = await this.query(`${cypher} SKIP $skip LIMIT ${PAGE}`, { skip, nodeIds });
      for (const row of r.rows) {
        const id = str(row.id);
        const name = str(row.name);
        if (id) {
          const job = jobs.get(id.split("::")[0]!);
          out.add(job ? symbolKeyFromNodeId(id, job.repo) : id);
        } else if (name) out.add(name);
      }
      if (r.rows.length < PAGE) break;
    }
    return [...out];
  }

  private async query(cypher: string, params: Record<string, unknown> = {}): Promise<Rows> {
    const r = (await this.caller.call("query_graph", { cypher, params })) as Rows | undefined;
    return { rows: r?.rows ?? [], truncated: r?.truncated };
  }

  private async *paged(cypher: string): AsyncIterable<Record<string, unknown>> {
    for (let skip = 0; ; skip += PAGE) {
      const r = await this.query(`${cypher} SKIP $skip LIMIT ${PAGE}`, { skip });
      yield* r.rows;
      if (r.rows.length < PAGE) return;
    }
  }

  private async jobs(): Promise<Map<string, { repo: string; commit?: string }>> {
    if (this.repoByJob) return this.repoByJob;
    const m = new Map<string, { repo: string; commit?: string }>();
    for await (const row of this.paged("MATCH (n:RepositoryNode) WHERE n.jobId IN $jobIds RETURN n.jobId AS jobId, n.repoUrl AS repoUrl, n.commitHash AS commit ORDER BY n.jobId")) {
      const jobId = String(row.jobId);
      m.set(jobId, { repo: repoName(str(row.repoUrl), jobId), commit: str(row.commit) });
    }
    this.repoByJob = m;
    return m;
  }

  async repositories() {
    return [...(await this.jobs()).values()];
  }

  async symbolKeyForNode(nodeId: string): Promise<string | undefined> {
    const job = nodeId.split("::")[0]!;
    const r = (await this.jobs()).get(job);
    return r ? symbolKeyFromNodeId(nodeId, r.repo) : undefined;
  }

  async *symbols(): AsyncIterable<CodeSymbol> {
    const jobs = await this.jobs();
    const repoOf = (jobId: unknown) => jobs.get(String(jobId));
    for await (const row of this.paged(
      "MATCH (n:ClassNode) WHERE n.jobId IN $jobIds RETURN n.jobId AS jobId, n.fullyQualifiedName AS fqn, n.className AS name, n.nodeType AS type, n.lineStart AS ls, n.lineEnd AS le ORDER BY n.nodeId",
    )) {
      const r = repoOf(row.jobId);
      const fqn = str(row.fqn);
      if (!r || !fqn) continue;
      const type = (str(row.type) ?? "").toLowerCase();
      yield codeSymbol({
        repo: r.repo, commit: r.commit, fqn, name: str(row.name) ?? fqn.split(".").pop()!,
        kind: type.includes("interface") ? "interface" : type.includes("enum") ? "enum" : "class",
        lineStart: int(row.ls), lineEnd: int(row.le),
      });
    }
    for await (const row of this.paged(
      "MATCH (n:MethodNode) WHERE n.jobId IN $jobIds RETURN n.nodeId AS id, n.jobId AS jobId, n.fullyQualifiedName AS fqn, n.methodName AS name, n.lineStart AS ls, n.lineEnd AS le ORDER BY n.nodeId",
    )) {
      const r = repoOf(row.jobId);
      const id = str(row.id);
      const fqn = str(row.fqn);
      const name = str(row.name);
      if (!r || !id || !fqn || !name) continue;
      const params = /\(([^)]*)\)$/.exec(id)?.[1] ?? "";
      yield codeSymbol({ repo: r.repo, commit: r.commit, kind: "method", fqn, name, member: name, params, lineStart: int(row.ls), lineEnd: int(row.le) });
    }
    for await (const row of this.paged(
      "MATCH (n:ConfigPropertyNode) WHERE n.jobId IN $jobIds RETURN DISTINCT n.jobId AS jobId, n.propertyKey AS key, n.filePath AS path ORDER BY key",
    )) {
      const r = repoOf(row.jobId);
      const key = str(row.key);
      if (!r || !key) continue;
      yield codeSymbol({ repo: r.repo, commit: r.commit, kind: "config-key", fqn: key, name: key, path: str(row.path) });
    }
  }

  async readSource(symbolKey: string): Promise<string | undefined> {
    const jobs = await this.jobs();
    const [repo, ...rest] = symbolKey.split("::");
    const job = [...jobs.entries()].find(([, v]) => v.repo === repo)?.[0];
    if (!job) return undefined;
    const r = (await this.caller.call("read_source", { nodeId: `${job}::${rest.join("::")}` })) as { content?: string; source?: string; text?: string } | string | undefined;
    if (typeof r === "string") return r;
    return r?.content ?? r?.source ?? r?.text;
  }
}
