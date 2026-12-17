import { toInstant } from "@kg/core";
import { markdownSections } from "@kg/inference";
import { JsonClient, SourceHttpError } from "./http.js";
import { adfToMarkdown, atlassianAuth, queryDate, wikiToMarkdown } from "./atlassian-format.js";
import { blocksFromConverted } from "./files.js";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent, DocumentBlock, DocumentReference } from "./types.js";

export interface JiraIssue {
  key: string;
  id?: string;
  fields: {
    summary: string;
    description?: unknown;
    issuetype?: { name: string };
    status?: { name: string };
    resolution?: { name: string } | null;
    resolutiondate?: string | null;
    priority?: { name: string };
    created?: string;
    updated?: string;
    reporter?: { displayName?: string } | null;
    assignee?: { displayName?: string } | null;
    components?: Array<{ name: string }>;
    labels?: string[];
    fixVersions?: Array<{ name: string }>;
    parent?: { key: string };
    issuelinks?: Array<{ type?: { outward?: string; inward?: string }; outwardIssue?: { key: string }; inwardIssue?: { key: string } }>;
    comment?: { comments: JiraComment[]; total?: number; startAt?: number };
    security?: { name: string } | null;
    [custom: string]: unknown;
  };
  changelog?: { total?: number; startAt?: number; histories: Array<{ id?: string; created: string; author?: { displayName?: string }; items: Array<{ field: string; fromString?: string | null; toString?: string | null }> }> };
}

export interface JiraComment {
  id: string;
  visibility?: unknown;
  jsdPublic?: boolean;
  body: unknown;
  author?: { displayName?: string };
  created: string;
}

interface Cursor {
  updated?: string;
}

const FIELDS = "summary,description,issuetype,status,resolution,resolutiondate,priority,created,updated,reporter,assignee,components,labels,fixVersions,parent,issuelinks,comment,security";
const TIMELINE_FIELDS = new Set(["status", "resolution", "assignee", "Fix Version", "Sprint", "Epic Link", "Component", "priority"]);

/**
 * Jira over REST with a token. root: { baseUrl, jql, deployment?, fields? (extra custom fields) }.
 * Incremental with `updated >= cursor`; comments and the changelog are read with each issue.
 * Cloud uses /rest/api/2/search/jql (token pages), Data Center /rest/api/2/search (offsets).
 */
export class JiraRestConnector implements Connector {
  readonly kind = "jira";

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const { baseUrl, jql, deployment } = ctx.source.root;
    const { projectKey, boardId } = ctx.source.root;
    if (projectKey !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(projectKey)) throw new Error("Invalid Jira project key");
    if (boardId !== undefined && !/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid Jira board id");
    if (!baseUrl || !jql) throw new Error("jira source needs root.baseUrl and root.jql");
    const cloud = deployment ? deployment === "cloud" : /\.atlassian\.net/i.test(baseUrl);
    const api = new JsonClient({ baseUrl: baseUrl.replace(/\/$/, ""), fetch: ctx.fetch, signal: ctx.signal, headers: atlassianAuth(await ctx.secret(), baseUrl, deployment) });
    const state: Cursor = cursor ? (JSON.parse(cursor) as Cursor) : {};
    const extra = ctx.source.root.fields ? `,${ctx.source.root.fields}` : "";
    const q = `(${jql})${projectKey ? ` AND project = ${projectKey}` : ""}${!boardId && state.updated ? ` AND updated >= "${queryDate(state.updated)}"` : ""} ORDER BY updated DESC`;
    const backfill = cloud && !boardId && !cursor ? ctx.atlassianBackfill : undefined;
    let newest = backfill?.resume?.newest ?? state.updated;
    const inventory = new Set<string>();
    for await (const issue of this.search(api, q, FIELDS + extra, cloud, boardId, backfill)) {
      if (typeof issue === "string") {
        await backfill?.save(issue, newest);
        continue;
      }
      if (projectKey && !issue.key.startsWith(`${projectKey}-`)) throw new Error("Issue outside configured Jira project");
      if (boardId) {
        const externalId = `issue:${issue.key}`;
        if (inventory.has(externalId)) throw new Error("Unstable Jira board inventory");
        inventory.add(externalId);
      }
      const partial: string[] = [];
      if (issue.fields.security === undefined) partial.push("restrictions");
      const comment = issue.fields.comment;
      let comments = comment?.comments ?? [];
      if (comment?.total === undefined || comment.total < 0) partial.push("comments");
      else if (comment.startAt || comment.total !== comments.length) {
        comments = await this.children<JiraComment>(api, issue.key, "comment", comment.total);
      }
      const shared = comments.filter(entry => entry.visibility == null && entry.jsdPublic !== false);
      if (shared.length !== comments.length && !partial.includes("comments")) partial.push("comments");
      const history = issue.changelog;
      if (history?.total === undefined || history.total < 0) partial.push("changelog");
      else if (history.startAt || history.total !== history.histories.length) {
        if (cloud) history.histories = await this.children(api, issue.key, "changelog", history.total);
        else partial.push("changelog");
      }
      yield { type: "document", doc: issueDocument(issue, shared, baseUrl, partial) };
      yield { type: "entities", entities: [{ kind: "ticket", key: issue.key, name: issue.fields.summary, aliases: [] }] };
      const u = toInstant(issue.fields.updated);
      if (u && (!newest || u > newest)) newest = u;
    }
    if (boardId) yield { type: "inventory", externalIds: [...inventory] };
    yield { type: "cursor", cursor: JSON.stringify({ updated: newest } satisfies Cursor) };
  }

  private async *search(api: JsonClient, jql: string, fields: string, cloud: boolean, boardId?: string, backfill?: ConnectorContext["atlassianBackfill"]): AsyncIterable<JiraIssue | string> {
    if (cloud && !boardId) {
      const tokens = new Set<string>();
      let token = backfill?.resume?.token;
      if (token) tokens.add(token);
      do {
        const r = await api.get<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>("/rest/api/2/search/jql", { jql, fields, expand: "changelog", maxResults: 100, nextPageToken: token }).catch(error => {
          if (token && error instanceof SourceHttpError && error.status >= 400 && error.status < 500 && error.status !== 429) {
            if (token === backfill?.resume?.token) backfill.invalidate();
            throw new Error(`Jira continuation rejected (HTTP ${error.status})`);
          }
          throw error;
        });
        if ((r.nextPageToken && typeof r.nextPageToken !== "string") || (r.isLast !== undefined && r.isLast === Boolean(r.nextPageToken))) {
          if (token) backfill?.invalidate();
          throw new Error("Incomplete Jira search");
        }
        yield* r.issues;
        token = r.nextPageToken;
        if (token && tokens.has(token)) {
          backfill?.invalidate();
          throw new Error("Repeated Jira search token");
        }
        if (token) {
          tokens.add(token);
          yield token;
        }
      } while (token);
      return;
    }
    let startAt = 0;
    let total: number | undefined;
    for (;;) {
      const path = boardId ? `/rest/agile/1.0/board/${boardId}/issue` : "/rest/api/2/search";
      const r = await api.get<{ issues: JiraIssue[]; total: number; startAt?: number }>(path, { jql, fields, expand: "changelog", maxResults: 100, startAt });
      if (boardId && (!Number.isSafeInteger(r.total) || r.startAt !== startAt || (total !== undefined && total !== r.total) || startAt + r.issues.length > r.total)) throw new Error("Unstable Jira board inventory");
      total = r.total;
      yield* r.issues;
      startAt += r.issues.length;
      if (!r.issues.length && startAt < r.total) throw new Error("Incomplete Jira inventory");
      if (r.issues.length === 0 || startAt >= r.total) return;
    }
  }

  private async children<Entry extends { id?: string }>(api: JsonClient, key: string, kind: "comment" | "changelog", total: number): Promise<Entry[]> {
    if (!Number.isSafeInteger(total) || total <= 0) throw new Error(`Invalid Jira ${kind} total`);
    const entries: Entry[] = [];
    const seen = new Set<string>();
    while (entries.length < total) {
      const startAt = entries.length;
      const page = await api.get<{ startAt: number; total: number; isLast?: boolean; comments?: Entry[]; values?: Entry[] }>(
        `/rest/api/2/issue/${encodeURIComponent(key)}/${kind}`, { startAt, maxResults: 100 });
      const rows = kind === "comment" ? page.comments : page.values;
      if (page.startAt !== startAt || page.total !== total || !rows?.length || startAt + rows.length > total ||
          (page.isLast !== undefined && page.isLast !== (startAt + rows.length === total))) throw new Error(`Incomplete Jira ${kind}`);
      for (const row of rows) {
        if (!row.id || seen.has(row.id)) throw new Error(`Unstable Jira ${kind}`);
        seen.add(row.id);
        entries.push(row);
      }
    }
    return entries;
  }
}

export function textOf(body: unknown): string {
  if (typeof body === "string") return wikiToMarkdown(body);
  if (body && typeof body === "object") return adfToMarkdown(body).trim();
  return "";
}

/** One issue: summary + description, each comment, and the changelog as a timeline. */
export function issueDocument(issue: JiraIssue, comments: JiraComment[], baseUrl: string, partialFields?: string[]): CanonicalDocument {
  const f = issue.fields;
  const facts = [
    f.issuetype?.name && `Type: ${f.issuetype.name}`,
    f.status?.name && `Status: ${f.status.name}`,
    f.resolution?.name && `Resolution: ${f.resolution.name}${f.resolutiondate ? ` (${f.resolutiondate.slice(0, 10)})` : ""}`,
    f.priority?.name && `Priority: ${f.priority.name}`,
    f.components?.length && `Components: ${f.components.map((c) => c.name).join(", ")}`,
    f.labels?.length && `Labels: ${f.labels.join(", ")}`,
    f.fixVersions?.length && `Fix versions: ${f.fixVersions.map((v) => v.name).join(", ")}`,
    f.parent?.key && `Parent: ${f.parent.key}`,
    f.assignee?.displayName && `Assignee: ${f.assignee.displayName}`,
  ].filter(Boolean);
  const desc = textOf(f.description);
  const blocks: DocumentBlock[] = [
    { headingPath: [], text: `${issue.key}: ${f.summary}\n\n${facts.join("\n")}`, author: f.reporter?.displayName, at: toInstant(f.created) },
    ...blocksFromConverted(markdownSections(desc)).map((b) => ({ ...b, headingPath: ["Description", ...b.headingPath] })),
    ...comments.map((c): DocumentBlock => ({
      headingPath: ["Comments"], text: `${c.author?.displayName ?? "someone"}: ${textOf(c.body)}`, kind: "comment", standalone: true, author: c.author?.displayName, at: toInstant(c.created),
    })).filter((b) => b.text.length > 3),
  ];
  const timeline = (issue.changelog?.histories ?? [])
    .flatMap((h) => h.items.filter((i) => TIMELINE_FIELDS.has(i.field)).map((i) => `${h.created.slice(0, 10)} ${h.author?.displayName ?? "someone"}: ${i.field} ${i.fromString ?? "∅"} → ${i.toString ?? "∅"}`))
    .sort();
  if (timeline.length) blocks.push({ headingPath: ["Timeline"], text: timeline.join("\n"), standalone: true });
  const references: DocumentReference[] = [
    ...(f.parent?.key ? [{ type: "ticket", key: f.parent.key } as DocumentReference] : []),
    ...(f.issuelinks ?? []).flatMap((l): DocumentReference[] => {
      const k = l.outwardIssue?.key ?? l.inwardIssue?.key;
      return k ? [{ type: "ticket", key: k }] : [];
    }),
  ];
  const authors = [...new Set([f.reporter?.displayName, ...comments.map((c) => c.author?.displayName)].filter((x): x is string => Boolean(x)))];
  return {
    externalId: `issue:${issue.key}`, kind: "issue", title: `${issue.key}: ${f.summary}`, url: `${baseUrl.replace(/\/$/, "")}/browse/${issue.key}`, authors, blocks, references,
    createdAt: toInstant(f.created), updatedAt: toInstant(f.updated),
    ...(f.security?.name ? { acl: [`security:${f.security.name}`] } : {}), ...(partialFields?.length ? { partialFields } : {}),
    metadata: { key: issue.key, status: f.status?.name, resolution: f.resolution?.name ?? null, type: f.issuetype?.name, components: (f.components ?? []).map((c) => c.name), epic: f.parent?.key, ...(f.resolutiondate ? { resolvedAt: toInstant(f.resolutiondate) } : {}) },
  };
}
