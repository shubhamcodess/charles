import { toInstant } from "@kg/core";
import { markdownSections } from "@kg/inference";
import { blocksFromConverted } from "./files.js";
import { connectMcp, StoredOAuthProvider, type ToolSession } from "./mcp-client.js";
import { assertPageScope, pageDocument, confluenceScopeCql, singlePageId, type ConfluencePage } from "./confluence.js";
import { issueDocument, type JiraIssue } from "./jira.js";
import { queryDate } from "./atlassian-format.js";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent } from "./types.js";

/**
 * How one MCP server exposes Atlassian operations: a tool name and an argument template per
 * operation. Templates use {placeholders}. Loaded from a pack (packs/atlassian-mcp-*.yaml), because
 * servers differ and their tool lists must be confirmed against the real server.
 */
export interface AtlassianToolMap {
  name: string;
  /** Optional tool that lists accessible sites for the configured binding. */
  resources?: { tool: string };
  confluenceSearch?: { tool: string; args: Record<string, string> };
  confluencePage?: { tool: string; args: Record<string, string> };
  confluenceComments?: { tool: string; args: Record<string, string> };
  jiraSearch?: { tool: string; args: Record<string, string> };
  jiraIssue?: { tool: string; args: Record<string, string> };
}

export function fillArgs(template: Record<string, string>, values: Record<string, string | number | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(template)) {
    const whole = /^\{(\w+)\}$/.exec(v);
    if (whole) {
      const val = values[whole[1]!];
      if (val !== undefined) out[k] = val;
    } else out[k] = v.replace(/\{(\w+)\}/g, (_, n: string) => String(values[n] ?? ""));
  }
  return out;
}

/** Find the first array of records in a tool result (servers wrap lists differently). */
export function findRecords(v: unknown, depth = 0): Array<Record<string, unknown>> {
  if (Array.isArray(v)) return v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  if (!v || typeof v !== "object" || depth > 3) return [];
  for (const key of ["results", "issues", "pages", "items", "values", "data", "comments"]) {
    const inner = (v as Record<string, unknown>)[key];
    if (Array.isArray(inner)) return findRecords(inner, depth + 1);
  }
  for (const inner of Object.values(v as Record<string, unknown>)) {
    const r = findRecords(inner, depth + 1);
    if (r.length) return r;
  }
  return [];
}

async function* searchPages(session: ToolSession, search: { tool: string; args: Record<string, string> },
  values: Record<string, string | number | undefined>, limit: number, signal?: AbortSignal) {
  const tokens = new Set<string>();
  const parameters = Object.values(search.args);
  let cursor: string | undefined;
  let start = 0;
  for (;;) {
    signal?.throwIfAborted();
    const raw = await session.call(search.tool, fillArgs(search.args, { ...values, start, limit, cursor, nextPageToken: cursor }));
    const records = findRecords(raw);
    const result = raw as { nextPageToken?: string; nextCursor?: string; _links?: { next?: string }; total?: number; isLast?: boolean } | null;
    const link = result?._links?.next;
    const token = result?.nextPageToken || result?.nextCursor || (link ? new URL(link, "https://local.invalid").searchParams.get("cursor") : undefined);
    yield records;
    start += records.length;
    if (token) {
      if (tokens.has(token) || !parameters.some((value) => value === "{cursor}" || value === "{nextPageToken}")) throw new Error("Unsupported or repeated MCP pagination token");
      tokens.add(token);
      cursor = token;
      continue;
    }
    const total = typeof result?.total === "number" && Number.isSafeInteger(result.total) && result.total >= 0 ? result.total : undefined;
    if (result?.isLast === true || (total !== undefined && start >= total)) return;
    if (!link && result?.isLast !== false && total === undefined && (records.length < limit || cursor)) return;
    if (!records.length || !parameters.includes("{start}")) throw new Error("MCP search cannot safely continue without pagination");
  }
}

function normaliseComment(c: Record<string, unknown>): Parameters<typeof pageDocument>[1][number] {
  const body = c.body as Record<string, unknown> | string | undefined;
  const storage = typeof body === "string" ? `<p>${body}</p>` : str((body?.storage as Record<string, unknown> | undefined)?.value) ?? `<p>${str(body?.value) ?? ""}</p>`;
  const version = c.version as Record<string, unknown> | undefined;
  const author = (c.author ?? version?.by) as Record<string, unknown> | undefined;
  return { id: str(c.id) ?? "", body: { storage: { value: storage } }, version: { when: str(version?.when) ?? str(c.created) ?? "", by: { displayName: str(author?.displayName) } } };
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);

/** Normalise a page record from any server into the REST shape, so one mapper serves all routes. */
export function normalisePage(rec: Record<string, unknown>): ConfluencePage & { markdown?: string } {
  const body = rec.body as Record<string, unknown> | string | undefined;
  const storage = typeof body === "string" ? undefined : str((body?.storage as Record<string, unknown> | undefined)?.value) ?? str(body?.value);
  const markdown = typeof body === "string" ? body : str(rec.content) ?? str(rec.markdown) ?? str((body as Record<string, unknown> | undefined)?.markdown);
  const version = rec.version as Record<string, unknown> | undefined;
  return {
    id: str(rec.id) ?? str((rec.content as Record<string, unknown> | undefined)?.id) ?? "",
    title: str(rec.title) ?? "",
    ...(storage ? { body: { storage: { value: storage } } } : {}),
    ...(markdown && !storage ? { markdown } : {}),
    version: { number: Number(version?.number ?? 0), when: str(version?.when) ?? str(version?.createdAt) ?? str(rec.lastModified) ?? str(rec.updated) ?? "" },
    _links: rec._links as ConfluencePage["_links"],
    space: rec.space as ConfluencePage["space"],
    ancestors: rec.ancestors as ConfluencePage["ancestors"],
  };
}

/**
 * Confluence or Jira through an MCP server behind the company's SSO. The first `kg source auth`
 * runs the browser sign-in; syncs then use the stored, encrypted refresh token. This route may not
 * expose comments, history or restrictions, so those fields are recorded as partial and the
 * artifacts get lower authority.
 */
export class AtlassianMcpConnector implements Connector {
  constructor(
    readonly kind: "confluence" | "jira",
    private readonly tools: AtlassianToolMap,
    private readonly connect: (ctx: ConnectorContext) => Promise<ToolSession> = defaultConnect,
  ) {}

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const single = this.kind === "confluence" ? singlePageId(ctx.source.root) : undefined;
    if (single && !this.tools.confluencePage) throw new Error("Single page requires a page tool");
    const session = await this.connect(ctx);
    try {
      const values: Record<string, string | number | undefined> = { ...ctx.source.root };
      if (this.tools.resources) {
        const sites = findRecords(await session.call(this.tools.resources.tool, {}));
        const { baseUrl, cloudId } = ctx.source.root;
        const matches = sites.filter((site) => {
          if (cloudId && cloudId !== str(site.id)) return false;
          if (!baseUrl) return true;
          return !!site.url && new URL(String(site.url)).origin === new URL(baseUrl).origin;
        });
        if (matches.length !== 1 || !str(matches[0]?.id)) throw new Error("Expected one matching Atlassian site");
        values.cloudId = str(matches[0]!.id);
      }
      const since = !single && cursor ? (JSON.parse(cursor) as { since?: string }).since : undefined;
      const newest = yield* (this.kind === "confluence" ? this.confluence(ctx, session, values, since) : this.jira(ctx, session, values, since));
      if (!single) yield { type: "cursor", cursor: JSON.stringify({ since: newest ?? since }) };
    } finally {
      await session.close();
    }
  }

  private async *confluence(ctx: ConnectorContext, s: ToolSession, values: Record<string, string | number | undefined>, since?: string): AsyncGenerator<ConnectorEvent, string | undefined> {
    const t = this.tools;
    const single = singlePageId(ctx.source.root);
    if (!single && !t.confluenceSearch) throw new Error(`pack ${t.name} has no confluenceSearch tool`);
    const cql = single ? undefined : `${confluenceScopeCql(ctx.source.root)}${since ? ` and lastmodified >= "${queryDate(since)}"` : ""} order by lastmodified desc`;
    const seen = new Set<string>();
    let newest = since;
    const partial = ["restrictions", ...(t.confluenceComments ? [] : ["comments"])];
    const pages = single ? [[{ id: single } as Record<string, unknown>]] : searchPages(s, t.confluenceSearch!, { ...values, cql }, 25, ctx.signal);
    for await (const found of pages) {
      const before = seen.size;
      for (const hit of found) {
        const id = str(hit.id) ?? str((hit.content as Record<string, unknown> | undefined)?.id);
        ctx.signal?.throwIfAborted();
        if (!id) throw new Error("Missing Confluence page id");
        if (seen.has(id)) continue;
        seen.add(id);
        const raw = t.confluencePage ? await s.call(t.confluencePage.tool, fillArgs(t.confluencePage.args, { ...values, pageId: id })) : hit;
        if (single && (!raw || typeof raw !== "object" || (Array.isArray(raw) && raw.length !== 1))) throw new Error("Cannot verify single page response");
        const page = normalisePage(Array.isArray(raw) ? (raw[0] as Record<string, unknown>) : typeof raw === "string" ? { id, title: str(hit.title), body: raw } : (raw as Record<string, unknown>));
        if (single) assertPageScope(ctx.source.root, page);
        page.id ||= id;
        page.title ||= str(hit.title) ?? id;
        let comments: Parameters<typeof pageDocument>[1] = [];
        if (t.confluenceComments) {
          const raw = findRecords(await s.call(t.confluenceComments.tool, fillArgs(t.confluenceComments.args, { ...values, pageId: id })));
          comments = raw.map(normaliseComment);
        }
        const doc = pageDocument(page, comments, ctx.source.root.baseUrl ?? "", partial);
        if (page.markdown) doc.blocks = [...blocksFromConverted(markdownSections(page.markdown)), ...doc.blocks.filter((b) => b.kind === "comment")];
        yield { type: "document", doc };
        const when = toInstant(page.version?.when);
        if (when && (!newest || when > newest)) newest = when;
      }
      if (found.length && before === seen.size) throw new Error("Received repeated Confluence page batch");
    }
    return newest;
  }

  private async *jira(ctx: ConnectorContext, s: ToolSession, values: Record<string, string | number | undefined>, since?: string): AsyncGenerator<ConnectorEvent, string | undefined> {
    const t = this.tools;
    if (!t.jiraSearch) throw new Error(`pack ${t.name} has no jiraSearch tool`);
    const { boardId, projectKey, jql: base } = ctx.source.root;
    if (boardId !== undefined) throw new Error("Jira board scope requires REST");
    if (!base?.trim() || (projectKey !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(projectKey))) throw new Error("Invalid Jira scope");
    const jql = `(${base})${projectKey ? ` AND project = ${projectKey}` : ""}${since ? ` AND updated >= "${queryDate(since)}"` : ""} ORDER BY updated DESC`;
    const seen = new Set<string>();
    let newest = since;
    for await (const found of searchPages(s, t.jiraSearch, { ...values, jql }, 50, ctx.signal)) {
      const before = seen.size;
      for (const hit of found) {
        const key = str(hit.key);
        ctx.signal?.throwIfAborted();
        if (!key) throw new Error("Missing Jira issue key");
        if (projectKey && !key.startsWith(`${projectKey}-`)) throw new Error("Issue outside configured Jira project");
        if (seen.has(key)) continue;
        seen.add(key);
        const raw = (t.jiraIssue ? await s.call(t.jiraIssue.tool, fillArgs(t.jiraIssue.args, { ...values, issueKey: key })) : hit) as Partial<JiraIssue>;
        const issue: JiraIssue = { key, fields: (raw.fields ?? (hit.fields as JiraIssue["fields"]) ?? { summary: str(hit.summary) ?? key }) as JiraIssue["fields"], changelog: raw.changelog };
        const comments = issue.fields.comment?.comments ?? [];
        const partial = [...(issue.changelog ? [] : ["changelog"]), ...(issue.fields.comment && (issue.fields.comment.total ?? comments.length) <= comments.length ? [] : ["comments"])];
        if (issue.fields.security === undefined) partial.push("restrictions");
        const doc: CanonicalDocument = issueDocument(issue, comments, ctx.source.root.baseUrl ?? "", partial);
        yield { type: "document", doc };
        yield { type: "entities", entities: [{ kind: "ticket", key, name: issue.fields.summary }] };
        const u = toInstant(issue.fields.updated);
        if (u && (!newest || u > newest)) newest = u;
      }
      if (found.length && before === seen.size) throw new Error("Received repeated Jira issue batch");
    }
    return newest;
  }
}

/**
 * The MCP server address of a source on the mcp-oauth route. `mcpUrl` is the name; `url` is read too,
 * because the sign-in once read that one, so sources set up either way sign in and sync alike.
 */
export function mcpServerUrl(root: Record<string, string>): string | undefined {
  return root.mcpUrl || root.url || undefined;
}

async function defaultConnect(ctx: ConnectorContext): Promise<ToolSession> {
  const url = mcpServerUrl(ctx.source.root);
  if (!url) throw new Error("MCP route needs root.mcpUrl, the Atlassian MCP server address");
  const provider = new StoredOAuthProvider(await ctx.secret(), async (json) => ctx.updateSecret?.(json), "http://127.0.0.1:8791/callback");
  return connectMcp(url, { authProvider: provider, fetch: ctx.fetch });
}
