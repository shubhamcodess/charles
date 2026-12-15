import { toInstant } from "@kg/core";
import { markdownSections } from "@kg/inference";
import { blocksFromConverted } from "./files.js";
import { connectMcp, StoredOAuthProvider, type ToolSession } from "./mcp-client.js";
import { pageDocument, confluenceScopeCql, type ConfluencePage } from "./confluence.js";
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
  /** Optional tool that lists accessible sites; its first result's `id` fills {cloudId}. */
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
    const session = await this.connect(ctx);
    try {
      const values: Record<string, string | number | undefined> = { ...ctx.source.root };
      if (this.tools.resources) {
        const sites = findRecords(await session.call(this.tools.resources.tool, {}));
        const site = sites.find((s) => !ctx.source.root.baseUrl || String(s.url ?? "").startsWith(ctx.source.root.baseUrl)) ?? sites[0];
        values.cloudId = str(site?.id);
      }
      const since = cursor ? (JSON.parse(cursor) as { since?: string }).since : undefined;
      const { events, newest } = this.kind === "confluence" ? await this.confluence(ctx, session, values, since) : await this.jira(ctx, session, values, since);
      yield* events;
      yield { type: "cursor", cursor: JSON.stringify({ since: newest ?? since }) };
    } finally {
      await session.close();
    }
  }

  private async confluence(ctx: ConnectorContext, s: ToolSession, values: Record<string, string | number | undefined>, since?: string) {
    const t = this.tools;
    if (!t.confluenceSearch) throw new Error(`pack ${t.name} has no confluenceSearch tool`);
    const cql = `${confluenceScopeCql(ctx.source.root)}${since ? ` and lastmodified >= "${queryDate(since)}"` : ""} order by lastmodified desc`;
    const events: ConnectorEvent[] = [];
    let newest = since;
    const partial = ["restrictions", ...(t.confluenceComments ? [] : ["comments"])];
    for (let start = 0; ; start += 25) {
      const found = findRecords(await s.call(t.confluenceSearch.tool, fillArgs(t.confluenceSearch.args, { ...values, cql, limit: 25, start })));
      for (const hit of found) {
        const id = str(hit.id) ?? str((hit.content as Record<string, unknown> | undefined)?.id);
        if (!id) continue;
        const raw = t.confluencePage ? await s.call(t.confluencePage.tool, fillArgs(t.confluencePage.args, { ...values, pageId: id })) : hit;
        const page = normalisePage(Array.isArray(raw) ? (raw[0] as Record<string, unknown>) : typeof raw === "string" ? { id, title: str(hit.title), body: raw } : (raw as Record<string, unknown>));
        page.id ||= id;
        page.title ||= str(hit.title) ?? id;
        let comments: Parameters<typeof pageDocument>[1] = [];
        if (t.confluenceComments) {
          const raw = findRecords(await s.call(t.confluenceComments.tool, fillArgs(t.confluenceComments.args, { ...values, pageId: id })));
          comments = raw.map(normaliseComment);
        }
        const doc = pageDocument(page, comments, ctx.source.root.baseUrl ?? "", partial);
        if (page.markdown) doc.blocks = [...blocksFromConverted(markdownSections(page.markdown)), ...doc.blocks.filter((b) => b.kind === "comment")];
        events.push({ type: "document", doc });
        const when = toInstant(page.version?.when);
        if (when && (!newest || when > newest)) newest = when;
      }
      if (found.length < 25) break;
    }
    return { events, newest };
  }

  private async jira(ctx: ConnectorContext, s: ToolSession, values: Record<string, string | number | undefined>, since?: string) {
    const t = this.tools;
    if (!t.jiraSearch) throw new Error(`pack ${t.name} has no jiraSearch tool`);
    const jql = `(${ctx.source.root.jql})${since ? ` AND updated >= "${queryDate(since)}"` : ""} ORDER BY updated DESC`;
    const events: ConnectorEvent[] = [];
    let newest = since;
    for (let start = 0; ; start += 50) {
      const found = findRecords(await s.call(t.jiraSearch.tool, fillArgs(t.jiraSearch.args, { ...values, jql, limit: 50, start })));
      for (const hit of found) {
        const key = str(hit.key);
        if (!key) continue;
        const raw = (t.jiraIssue ? await s.call(t.jiraIssue.tool, fillArgs(t.jiraIssue.args, { ...values, issueKey: key })) : hit) as Partial<JiraIssue>;
        const issue: JiraIssue = { key, fields: (raw.fields ?? (hit.fields as JiraIssue["fields"]) ?? { summary: str(hit.summary) ?? key }) as JiraIssue["fields"], changelog: raw.changelog };
        const comments = issue.fields.comment?.comments ?? [];
        const partial = [...(issue.changelog ? [] : ["changelog"]), ...(issue.fields.comment ? [] : ["comments"])];
        const doc: CanonicalDocument = issueDocument(issue, comments, ctx.source.root.baseUrl ?? "", partial);
        events.push({ type: "document", doc }, { type: "entities", entities: [{ kind: "ticket", key, name: issue.fields.summary }] });
        const u = toInstant(issue.fields.updated);
        if (u && (!newest || u > newest)) newest = u;
      }
      if (found.length < 50) break;
    }
    return { events, newest };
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
  return connectMcp(url, { authProvider: provider });
}
