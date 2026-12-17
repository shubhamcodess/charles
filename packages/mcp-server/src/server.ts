import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ARTIFACT_KINDS, type KeyScope, type Viewer } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { Ranker } from "@kg/ranking";
import { hasScope, type Admin } from "@kg/admin";
import { VisibilityCheck, changeTimeline, formatChangeTimeline, history, recordLink, type Channel, type Ledger, type Verifier } from "@kg/ledger";
import { renderPack, quote, SOURCE_NOTE } from "./format.js";
import { ingestStatus, knowledgeOverview, readArtifact } from "./knowledge.js";

export interface ToolContext {
  store: KnowledgeStore;
  ranker: Ranker;
  projectId: string;
  scopes: KeyScope[];
  /** Central mode: what this caller may read in the source systems. */
  viewer?: Viewer;
  /** Name of the caller's key; written as the author of what the caller records. */
  keyName?: string;
  ledger?: Ledger;
  channel?: Channel;
  verifier?: Verifier;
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

/** One MCP server per request, scoped to the project of the caller's key. `record` needs a write key. */
export function createKnowledgeServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: "knowledge", version: ctx.version ?? "0.1.0" },
    {
      instructions:
        "Knowledge graph for one project: documents, tickets, pull requests, commits and decisions, linked to code symbols. " +
        "Start with knowledge_overview. Use ask_context for questions, context_for_code with a code-graph node id, and read_artifact to read more. " +
        "decisions lists what was decided with supersession chains; history gives a dated timeline for code or a ticket; changes counts commits, PRs and tickets per repo, epic or component over time; conventions lists repository rules. " +
        "Items flagged needsVerification or drifted may no longer match the code: check them with verify, or read the code. Tell feedback which results helped. " +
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
      const o = await knowledgeOverview(store, projectId, ctx.channel, ctx.viewer);
      return { out: text(JSON.stringify(o, null, 2), o), ids: [] };
    }),
  );

  server.registerTool(
    "ingest_status",
    { title: "Ingest status", description: "Per-source cursor, last sync, errors, and queued or running jobs.", inputSchema: {}, annotations: ro },
    async () => timed("ingest_status", {}, async () => {
      const s = await ingestStatus(store, projectId, ctx.viewer);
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
        mode: z.enum(["auto", "local_only", "live"]).optional().describe("Live requires one opted-in personal Confluence source and pageId"),
        sourceIds: z.array(z.string().min(1)).min(1).optional(),
        pageId: z.string().regex(/^[1-9]\d*$/).optional(),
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
      const p = await ranker.ask(projectId, { ...a, viewer: ctx.viewer });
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
      const r = await ranker.search(projectId, a.query, { ...a, viewer: ctx.viewer });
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
      const p = await ranker.forCode(projectId, a, { ...a, viewer: ctx.viewer });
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
      const r = await readArtifact(store, projectId, a, ctx.viewer);
      if (!r) return { out: fail(`No artifact or segment ${a.id} in this project.`), ids: [] };
      const head = `${r.artifact.title} (${r.artifact.kind}, v${r.artifact.version}, ${r.artifact.status})${r.artifact.url ? ` ${r.artifact.url}` : ""}\nsegments ${r.offset + 1}-${r.offset + r.segments.length} of ${r.total}${r.nextOffset !== undefined ? `  nextOffset: ${r.nextOffset}` : ""}\n${SOURCE_NOTE}`;
      const body = r.segments.map((s) => `${s.locator.headingPath?.length ? `## ${s.locator.headingPath.join(" > ")}` : ""}${s.status !== "live" ? ` [${s.status}]` : ""}\n${quote(s.id, s.text)}`).join("\n\n");
      return { out: text(`${head}\n\n${body}`, r as unknown as Record<string, unknown>), ids: r.segments.map((s) => s.id) };
    }),
  );

  if (ctx.ledger) registerLedgerTools(server, ctx, timed);
  registerFeedbackTools(server, ctx, timed);
  return server;
}

type Timed = (tool: string, args: unknown, fn: () => Promise<{ out: ToolResult; ids: string[] }>) => Promise<ToolResult>;

function registerLedgerTools(server: McpServer, ctx: ToolContext, timed: Timed): void {
  const { store, ranker, projectId } = ctx;
  const ledger = ctx.ledger!;
  const ro = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    "decisions",
    {
      title: "Decisions",
      description:
        "Dated timeline of what the project wrote about a decision: matching passages from every source and every version (an edited page keeps its older text, marked with when it was replaced), plus decisions people or agents recorded. Oldest first. It does not say which decision holds: read the entries, weigh date, source and authority, and decide. Entries flagged 'decision wording' use phrasing like 'we decided' or come from an ADR; most decisions are written without such phrasing, so read unflagged entries too.",
      inputSchema: {
        query: z.string().optional().describe("What the decision is about, in plain words"),
        scope: z.array(z.string()).optional().describe("Services, classes, tickets or other names the decision covers"),
        asOf: z.string().optional().describe("ISO date: leave out what was written after it"),
        limit: z.number().int().min(1).max(50).optional().describe("Most passages (default 20)"),
      },
      annotations: ro,
    },
    async (a) => timed("decisions", a, async () => {
      if (!a.query?.trim() && !a.scope?.length) return { out: fail("Pass a query or a scope."), ids: [] };
      const t = await ledger.timeline(ranker, projectId, { ...a, viewer: ctx.viewer });
      if (!t.entries.length) return { out: text("Nothing found. Try a broader query, other names in scope, or ask_context."), ids: [] };
      const body = [SOURCE_NOTE, "", `Timeline for "${t.query}", oldest first. You decide what holds now.`, ""];
      t.entries.forEach((e, n) => {
        const flags = [
          e.type === "recorded" ? `recorded decision, ${e.status}${e.supersededBy ? `, superseded by ${e.supersededBy}` : ""}${e.supersedes?.length ? `, supersedes ${e.supersedes.join(", ")}` : ""}` : "",
          e.replacedAt ? `older version, replaced ${e.replacedAt.slice(0, 10)}` : "",
          e.type === "passage" && e.decisionWording ? "decision wording" : "",
        ].filter(Boolean);
        body.push(`[${n + 1}] ${e.at.slice(0, 10)} ${e.title} (${e.kind}, authority ${e.authority.toFixed(2)}${e.authors.length ? `, by ${e.authors.slice(0, 3).join(", ")}` : ""})${flags.length ? ` [${flags.join("; ")}]` : ""}`);
        if (e.citation) body.push(`cite: ${e.citation}`);
        body.push(`ids: ${e.type === "passage" ? `segment ${e.id}, artifact ${e.artifactId}` : `decision ${e.id}`}`);
        body.push(quote(e.id, e.text));
        body.push("");
      });
      return { out: text(body.join("\n"), t as unknown as Record<string, unknown>), ids: t.entries.map((e) => e.id) };
    }),
  );

  server.registerTool(
    "history",
    {
      title: "History",
      description: "Dated timeline of commits, PRs, tickets, documents and decisions for a piece of code, a ticket key, a service or another known name, oldest first.",
      inputSchema: {
        nodeId: z.string().optional().describe("Code-graph node id"),
        symbolKey: z.string().optional(),
        repo: z.string().optional(),
        path: z.string().optional(),
        name: z.string().optional().describe("Ticket key, service, class or other name"),
        asOf: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: ro,
    },
    async (a) => timed("history", a, async () => {
      if (!a.nodeId && !a.symbolKey && !a.path && !a.name) return { out: fail("Pass nodeId, symbolKey, repo and path, or name."), ids: [] };
      const t = await history(store, ranker, projectId, a, { ...(a.limit ? { limit: a.limit } : {}), ...(a.asOf ? { asOf: a.asOf } : {}), viewer: ctx.viewer });
      if (!t.targets.length) return { out: fail("Nothing in this project matches that target."), ids: [] };
      const lines = t.entries.map((e) => `${e.at.slice(0, 10)}  ${e.type === "decision" ? `decision ${e.status ?? ""}` : e.kind}  ${e.title}  (${e.id}${e.url ? ` ${e.url}` : ""})  via ${e.via.join(", ")}`);
      const head = `targets: ${t.targets.slice(0, 8).join(", ")}${t.targets.length > 8 ? ` (+${t.targets.length - 8})` : ""}\n${t.entries.length} entries${t.truncated ? " (more: raise limit)" : ""}`;
      return { out: text(`${head}\n\n${lines.join("\n") || "No linked history."}`, t as unknown as Record<string, unknown>), ids: t.entries.map((e) => e.id) };
    }),
  );

  server.registerTool(
    "changes",
    {
      title: "Change timeline",
      description:
        "Where work went over time: commits, pull requests and tickets per repository, epic or component, per week or month, counted from the sources. " +
        "Use it for questions like which services changed most this quarter or when an epic's work happened. Commits and PRs reach an epic or component through the tickets they reference.",
      inputSchema: {
        by: z.enum(["repo", "epic", "component"]).optional(),
        bucket: z.enum(["week", "month"]).optional(),
        from: z.string().optional().describe("ISO date, inclusive"),
        to: z.string().optional().describe("ISO date, exclusive"),
        only: z.array(z.string()).optional().describe("Group keys to keep: repo names, epic keys or component names"),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: ro,
    },
    async (a) => timed("changes", a, async () => {
      const t = await changeTimeline(store, projectId, { ...a, viewer: ctx.viewer });
      return { out: text(formatChangeTimeline(t), t as unknown as Record<string, unknown>), ids: t.groups.flatMap((g) => g.recent.map((r) => r.artifactId)) };
    }),
  );

  server.registerTool(
    "conventions",
    {
      title: "Conventions",
      description: "Commit and review rules for a repository with support counts and examples. Commit rules are counted from history; review rules are candidates until a person confirms them.",
      inputSchema: { repo: z.string().optional() },
      annotations: ro,
    },
    async (a) => timed("conventions", a, async () => {
      // Rules a person rejected are left out; commit rules are counts, review rules need a person's yes.
      const cs = (await store.listConventions(projectId, a.repo)).filter((c) => !c.rejected);
      if (!cs.length) return { out: text("No conventions recorded yet for this scope."), ids: [] };
      const state = (c: (typeof cs)[number]) => (c.kind === "commit" ? "counted" : c.confirmed ? "confirmed" : "candidate");
      const lines = cs.map((c) => `- ${c.rule} [${c.kind}${c.repo ? `, ${c.repo}` : ""}, ${state(c)}] ${c.support}/${c.total}${c.examples.length ? `\n  e.g. ${c.examples.slice(0, 2).join(" | ")}` : ""}`);
      return { out: text(`${SOURCE_NOTE}\n\n${lines.join("\n")}`, { conventions: cs } as unknown as Record<string, unknown>), ids: cs.map((c) => c.id) };
    }),
  );

  server.registerTool(
    "record",
    {
      title: "Record knowledge",
      description:
        "Add knowledge (needs a write key). kind note: a note in the project channel. kind decision: a decision the user confirmed; it enters the ledger and replaces only the decisions named in supersedes. " +
        "kind link: connect a segment or decision (from) to code, an artifact, a segment or a decision (to). Record a decision only after the user has confirmed it.",
      inputSchema: {
        kind: z.enum(["note", "decision", "link"]),
        text: z.string().optional().describe("The note or the decision statement"),
        rationale: z.string().optional(),
        scope: z.array(z.string()).optional().describe("Names the decision covers: services, classes, tickets"),
        evidence: z.array(z.string()).optional().describe("Segment ids the decision or note rests on"),
        from: z.string().optional().describe("For a link: seg_... or dec_..."),
        to: z.string().optional().describe("For a link: code-graph node id, symbol key, art_..., seg_... or dec_..."),
        confirmedBy: z.string().optional().describe("Who confirmed a decision, if not the key's owner"),
        supersedes: z.array(z.string()).optional().describe("For a decision: dec_... ids of recorded decisions it replaces, as the user confirmed"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (a) => timed("record", { ...a, text: a.text?.slice(0, 200) }, async () => {
      if (!hasScope(ctx.scopes, "write")) return { out: fail("This key is read-only. Ask the user for a key with the write scope."), ids: [] };
      const author = ctx.keyName ? `agent:${ctx.keyName}` : "agent";
      try {
        if (a.kind === "link") {
          if (!a.from || !a.to) return { out: fail("A link needs from and to."), ids: [] };
          const r = await recordLink(store, ranker, projectId, { from: a.from, to: a.to, author, ...(a.text ? { note: a.text } : {}) });
          return { out: text(`Linked ${a.from} to ${r.resolved.kind} ${r.resolved.ids.join(", ")}.`, r as unknown as Record<string, unknown>), ids: r.links.map((l) => l.id) };
        }
        if (!a.text?.trim()) return { out: fail("Pass text."), ids: [] };
        if (a.kind === "decision") {
          const r = await ledger.record(projectId, {
            statement: a.text, author, origin: "agent",
            ...(a.rationale ? { rationale: a.rationale } : {}), ...(a.scope ? { scope: a.scope } : {}), ...(a.evidence ? { evidence: a.evidence } : {}),
            ...(a.confirmedBy ? { deciders: [a.confirmedBy] } : {}), ...(a.supersedes?.length ? { supersedes: a.supersedes } : {}),
          });
          ranker.invalidate(projectId);
          const extra = r.superseded.length ? [`superseded: ${r.superseded.join(", ")}`] : [];
          return { out: text([`Recorded ${r.decision.id} (scope: ${r.decision.scope.join(", ") || "none resolved"}).`, ...extra].join("\n"), r as unknown as Record<string, unknown>), ids: [r.decision.id] };
        }
        if (!ctx.channel) return { out: fail("Notes are not available on this server."), ids: [] };
        const r = await ctx.channel.post(projectId, { author, text: a.text, ...(a.scope ? { scope: a.scope } : {}) });
        if (a.evidence?.length) for (const seg of a.evidence) await recordLink(store, ranker, projectId, { from: r.segmentIds[0]!, to: seg, author, note: "note evidence" }).catch(() => undefined);
        ranker.invalidate(projectId);
        return { out: text(`Noted as ${r.artifactId}.`, r as unknown as Record<string, unknown>), ids: [r.artifactId] };
      } catch (e) {
        return { out: fail(e instanceof Error ? e.message : String(e)), ids: [] };
      }
    }),
  );
}

function registerFeedbackTools(server: McpServer, ctx: ToolContext, timed: Timed): void {
  const { store, projectId } = ctx;
  if (ctx.verifier) {
    const verifier = ctx.verifier;
    server.registerTool(
      "verify",
      {
        title: "Verify against code",
        description:
          "Check a segment's or claim's statements about code against the paired code graph (names exist, calls, topics, config keys, routes; behaviour against the source). " +
          "Without a verdict it runs the checks. With a verdict (needs a write key) it records what you found after reading the code yourself; that verdict holds until the code changes.",
        inputSchema: {
          id: z.string().describe("seg_... or clm_..."),
          verdict: z.enum(["supported", "contradicted", "insufficient"]).optional(),
          evidence: z.string().optional().describe("With a verdict: what you read (file, symbol, line) that settles it"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      async (a) => timed("verify", a, async () => {
        try {
          const target = a.id.startsWith("clm_") ? (await store.listClaims(projectId)).find((c) => c.id === a.id)?.segmentId : a.id;
          if (ctx.viewer && target && !(await new VisibilityCheck(store, ctx.viewer).visibleSegments([target])).has(target)) return { out: fail(`No segment or claim ${a.id} in this project.`), ids: [] };
          if (a.verdict) {
            if (!hasScope(ctx.scopes, "write")) return { out: fail("Recording a verdict needs a key with the write scope."), ids: [] };
            const v = await verifier.recordVerdict(projectId, a.id, a.verdict, "agent", [ctx.keyName ? `agent:${ctx.keyName}` : "agent", a.evidence].filter(Boolean).join(": "));
            ctx.ranker.invalidate(projectId);
            return { out: text(`Recorded ${a.verdict} for ${a.id}${v.commit ? ` at ${v.commit}` : ""}.`, v as unknown as Record<string, unknown>), ids: [a.id] };
          }
          let segmentId = a.id;
          if (a.id.startsWith("clm_")) {
            const claim = (await store.listClaims(projectId)).find((c) => c.id === a.id);
            if (!claim) return { out: fail(`No claim ${a.id} in this project.`), ids: [] };
            segmentId = claim.segmentId;
          }
          const [r] = await verifier.verifySegments(projectId, [segmentId]);
          if (!r) return { out: fail(`No segment ${segmentId} in this project.`), ids: [] };
          const lines = r.claims.map((c) => `- [${c.verdict}] ${c.claim.predicate} ${c.claim.subject}${c.claim.object ? ` → ${c.claim.object}` : ""}${c.evidence ? ` (${c.evidence})` : ""} ${c.claim.id}`);
          const head = `${segmentId}: ${r.state}${r.commit ? ` at ${r.commit}` : ""}${r.claims.length ? "" : " (no statements about known code)"}`;
          return { out: text([head, ...lines].join("\n"), r as unknown as Record<string, unknown>), ids: [segmentId] };
        } catch (e) {
          return { out: fail(e instanceof Error ? e.message : String(e)), ids: [] };
        }
      }),
    );
  }

  server.registerTool(
    "feedback",
    {
      title: "Feedback on results",
      description: "Say which results of an ask_context or search_knowledge call helped and which did not (needs a write key). Used to tune ranking for this project.",
      inputSchema: {
        queryId: z.string(),
        helpful: z.array(z.string()).optional().describe("Segment ids that helped"),
        unhelpful: z.array(z.string()).optional().describe("Segment ids that did not"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (a) => timed("feedback", a, async () => {
      if (!hasScope(ctx.scopes, "write")) return { out: fail("This key is read-only. Ask the user for a key with the write scope."), ids: [] };
      const logs = await store.listQueryLogs(projectId, 500);
      if (!logs.some((l) => l.id === a.queryId)) return { out: fail(`No recent query ${a.queryId} in this project.`), ids: [] };
      await store.updateQueryFeedback(a.queryId, a.helpful ?? [], a.unhelpful ?? []);
      return { out: text(`Thanks: ${a.helpful?.length ?? 0} helpful, ${a.unhelpful?.length ?? 0} not.`), ids: [a.queryId] };
    }),
  );
}

export interface McpHttpDeps {
  store: KnowledgeStore;
  ranker: Ranker;
  admin: Admin;
  ledger?: Ledger;
  channel?: Channel;
  verifier?: Verifier;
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
  const server = createKnowledgeServer({
    store: deps.store, ranker: deps.ranker, projectId: auth.projectId, scopes: auth.key.scopes, keyName: auth.key.name, ...(auth.viewer ? { viewer: auth.viewer } : {}),
    ...(deps.ledger ? { ledger: deps.ledger } : {}), ...(deps.channel ? { channel: deps.channel } : {}), ...(deps.verifier ? { verifier: deps.verifier } : {}), ...(deps.audit ? { audit: deps.audit } : {}), ...(deps.version ? { version: deps.version } : {}),
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req as IncomingMessage & { auth?: never }, res, body);
}
