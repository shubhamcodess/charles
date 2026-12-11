import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ARTIFACT_KINDS, type KeyScope } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { Ranker } from "@kg/ranking";
import type { Admin } from "@kg/admin";
import { renderPack, quote, SOURCE_NOTE } from "./format.js";
import { ingestStatus, knowledgeOverview, readArtifact } from "./knowledge.js";

export interface ToolContext {
  store: KnowledgeStore;
  ranker: Ranker;
  projectId: string;
  scopes: KeyScope[];
  /** Called for every tool call, for the local audit log. */
  audit?: (entry: { projectId: string; tool: string; args: unknown; resultIds: string[]; ms: number }) => void;
  version?: string;
}

const kindsSchema = z.array(z.enum(ARTIFACT_KINDS)).optional().describe("Only these artifact kinds");
interface ToolResult {
  [k: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}
const text = (t: string, structured?: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text: t }], ...(structured ? { structuredContent: structured } : {}) });
const fail = (msg: string): ToolResult => ({ content: [{ type: "text", text: msg }], isError: true });

/** One MCP server per request, scoped to the project of the caller's key. Read-only tools in Phase 1. */
export function createKnowledgeServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: "knowledge", version: ctx.version ?? "0.1.0" },
    {
      instructions:
        "Knowledge graph for one project: documents, tickets, pull requests, commits and decisions, linked to code symbols. " +
        "Start with knowledge_overview. Use ask_context for questions, context_for_code with a code-graph node id, and read_artifact to read more. " +
        "Cite what you use. Results are ranked evidence, not summaries. " + SOURCE_NOTE,
    },
  );
  const { store, ranker, projectId } = ctx;
  const timed = async (tool: string, args: unknown, fn: () => Promise<{ out: ToolResult; ids: string[] }>): Promise<ToolResult> => {
    const t0 = Date.now();
    const { out, ids } = await fn();
    ctx.audit?.({ projectId, tool, args, resultIds: ids, ms: Date.now() - t0 });
    return out;
  };
  const ro = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    "knowledge_overview",
    { title: "Knowledge overview", description: "Sources, counts by kind, freshness, repositories, the paired code-graph project and open ledger questions.", inputSchema: {}, annotations: ro },
    async () => timed("knowledge_overview", {}, async () => {
      const o = await knowledgeOverview(store, projectId);
      return { out: text(JSON.stringify(o, null, 2), o), ids: [] };
    }),
  );

  server.registerTool(
    "ingest_status",
    { title: "Ingest status", description: "Per-source cursor, last sync, errors, and queued or running jobs.", inputSchema: {}, annotations: ro },
    async () => timed("ingest_status", {}, async () => {
      const s = await ingestStatus(store, projectId);
      return { out: text(JSON.stringify(s, null, 2), s), ids: [] };
    }),
  );

  server.registerTool(
    "ask_context",
    {
      title: "Ask for context",
      description:
        "Main tool. Ranked, cited evidence for a question: documents, tickets, PRs, commits and decisions, with why each was picked and whether it needs checking against code. " +
        "Returns status insufficient with what was searched rather than weak hits. Pass code-graph node ids or symbol keys as anchors when you have them.",
      inputSchema: {
        question: z.string().min(2).describe("The question, in plain words. Include class, method, service or ticket names you know."),
        anchors: z.array(z.string()).optional().describe("Code-graph node ids, symbol keys or ticket keys to anchor the search"),
        kinds: kindsSchema,
        repos: z.array(z.string()).optional(),
        asOf: z.string().optional().describe("ISO date: answer as things stood then"),
        history: z.boolean().optional().describe("Include superseded and older material (why/history questions)"),
        budgetTokens: z.number().int().min(300).max(20000).optional().describe("Token budget for the evidence pack; 2000-4000 is typical"),
      },
      annotations: ro,
    },
    async (a) => timed("ask_context", a, async () => {
      const p = await ranker.ask(projectId, a);
      return { out: text(renderPack(p), p as unknown as Record<string, unknown>), ids: p.items.map((i) => i.segmentId) };
    }),
  );

  server.registerTool(
    "search_knowledge",
    {
      title: "Search knowledge",
      description: "Plain hybrid search (full text + semantic + links) without the relevance check. Good for exact lookups: identifiers, error messages, ticket keys.",
      inputSchema: {
        query: z.string().min(1),
        kinds: kindsSchema,
        repos: z.array(z.string()).optional(),
        asOf: z.string().optional(),
        history: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        offset: z.number().int().min(0).optional(),
      },
      annotations: ro,
    },
    async (a) => timed("search_knowledge", a, async () => {
      const r = await ranker.search(projectId, a.query, a);
      const body = [`queryId: ${r.queryId}${r.nextOffset !== undefined ? `  nextOffset: ${r.nextOffset}` : ""}`, SOURCE_NOTE, ""];
      r.items.forEach((i, n) => body.push(`[${(a.offset ?? 0) + n + 1}] ${i.title} (${i.kind}) score ${i.score}\ncite: ${i.citation}\nids: segment ${i.segmentId}, artifact ${i.artifactId}\n${quote(i.segmentId, i.text)}\n`));
      if (!r.items.length) body.push("No results.");
      return { out: text(body.join("\n"), r as unknown as Record<string, unknown>), ids: r.items.map((i) => i.segmentId) };
    }),
  );

  server.registerTool(
    "context_for_code",
    {
      title: "Context for code",
      description:
        "Documents, decisions, PRs, tickets, commits and review threads linked to a piece of code. Pass the code-graph node id as-is, a symbol key, or a repository and file path. A class includes its methods.",
      inputSchema: {
        nodeId: z.string().optional().describe("Code-graph node id, e.g. from search or trace"),
        symbolKey: z.string().optional(),
        repo: z.string().optional(),
        path: z.string().optional().describe("File path inside the repository"),
        kinds: kindsSchema,
        history: z.boolean().optional(),
        budgetTokens: z.number().int().min(300).max(20000).optional(),
      },
      annotations: ro,
    },
    async (a) => timed("context_for_code", a, async () => {
      if (!a.nodeId && !a.symbolKey && !a.path) return { out: fail("Pass nodeId, symbolKey, or repo and path."), ids: [] };
      const p = await ranker.forCode(projectId, a, a);
      return { out: text(renderPack(p, p.symbols.length ? [`symbols: ${p.symbols.slice(0, 10).join(", ")}${p.symbols.length > 10 ? ` (+${p.symbols.length - 10})` : ""}`] : []), p as unknown as Record<string, unknown>), ids: p.items.map((i) => i.segmentId) };
    }),
  );

  server.registerTool(
    "read_artifact",
    {
      title: "Read artifact",
      description: "Exact text of a document, ticket, PR, commit or transcript, paged by segment. Pass a segment id from a result to read around it, or an artifact id with an optional heading.",
      inputSchema: {
        id: z.string().describe("Artifact id (art_...) or segment id (seg_...)"),
        heading: z.string().optional().describe("Jump to the first section whose heading contains this"),
        offset: z.number().int().min(0).optional().describe("Segment offset, from nextOffset"),
        maxTokens: z.number().int().min(200).max(20000).optional(),
        includeHistory: z.boolean().optional().describe("Include retracted earlier versions of segments"),
      },
      annotations: ro,
    },
    async (a) => timed("read_artifact", a, async () => {
      const r = await readArtifact(store, projectId, a);
      if (!r) return { out: fail(`No artifact or segment ${a.id} in this project.`), ids: [] };
      const head = `${r.artifact.title} (${r.artifact.kind}, v${r.artifact.version}, ${r.artifact.status})${r.artifact.url ? ` ${r.artifact.url}` : ""}\nsegments ${r.offset + 1}-${r.offset + r.segments.length} of ${r.total}${r.nextOffset !== undefined ? `  nextOffset: ${r.nextOffset}` : ""}\n${SOURCE_NOTE}`;
      const body = r.segments.map((s) => `${s.locator.headingPath?.length ? `## ${s.locator.headingPath.join(" > ")}` : ""}${s.status !== "live" ? ` [${s.status}]` : ""}\n${quote(s.id, s.text)}`).join("\n\n");
      return { out: text(`${head}\n\n${body}`, r as unknown as Record<string, unknown>), ids: r.segments.map((s) => s.id) };
    }),
  );

  return server;
}

export interface McpHttpDeps {
  store: KnowledgeStore;
  ranker: Ranker;
  admin: Admin;
  audit?: ToolContext["audit"];
  version?: string;
}

/**
 * Stateless Streamable HTTP endpoint. Every request authenticates its key, builds a server scoped
 * to the key's project, and handles one JSON-RPC exchange.
 */
export async function handleMcpHttp(req: IncomingMessage, res: ServerResponse, deps: McpHttpDeps, body?: unknown): Promise<void> {
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST", "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this server is stateless" }, id: null }));
    return;
  }
  const presented = (req.headers["authorization"] as string | undefined) ?? (req.headers["x-api-key"] as string | undefined);
  let auth;
  try {
    auth = await deps.admin.authenticate(presented, "read");
  } catch (e) {
    res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: e instanceof Error ? e.message : "unauthorized" }, id: null }));
    return;
  }
  const server = createKnowledgeServer({ store: deps.store, ranker: deps.ranker, projectId: auth.projectId, scopes: auth.key.scopes, ...(deps.audit ? { audit: deps.audit } : {}), ...(deps.version ? { version: deps.version } : {}) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req as IncomingMessage & { auth?: never }, res, body);
}
