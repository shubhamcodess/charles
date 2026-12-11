import { toInstant } from "@kg/core";
import { markdownSections } from "@kg/inference";
import { JsonClient } from "./http.js";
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
    comment?: { comments: JiraComment[]; total?: number };
    security?: { name: string } | null;
    [custom: string]: unknown;
  };
  changelog?: { histories: Array<{ created: string; author?: { displayName?: string }; items: Array<{ field: string; fromString?: string | null; toString?: string | null }> }> };
}

export interface JiraComment {
  id: string;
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
    if (!baseUrl || !jql) throw new Error("jira source needs root.baseUrl and root.jql");
    const cloud = deployment ? deployment === "cloud" : /\.atlassian\.net/i.test(baseUrl);
    const api = new JsonClient({ baseUrl: baseUrl.replace(/\/$/, ""), fetch: ctx.fetch, signal: ctx.signal, headers: atlassianAuth(await ctx.secret(), baseUrl, deployment) });
    const state: Cursor = cursor ? (JSON.parse(cursor) as Cursor) : {};
    const extra = ctx.source.root.fields ? `,${ctx.source.root.fields}` : "";
    const q = `(${jql})${state.updated ? ` AND updated >= "${queryDate(state.updated)}"` : ""} ORDER BY updated DESC`;
    let newest = state.updated;
    const projects = new Set<string>();
    for await (const issue of this.search(api, q, FIELDS + extra, cloud)) {
      const comments = await this.allComments(api, issue);
      yield { type: "document", doc: issueDocument(issue, comments, baseUrl) };
      yield { type: "entities", entities: [{ kind: "ticket", key: issue.key, name: issue.fields.summary, aliases: [] }] };
      projects.add(issue.key.split("-")[0]!);
      const u = toInstant(issue.fields.updated);
      if (u && (!newest || u > newest)) newest = u;
    }
    yield { type: "cursor", cursor: JSON.stringify({ updated: newest } satisfies Cursor) };
  }

  private async *search(api: JsonClient, jql: string, fields: string, cloud: boolean): AsyncIterable<JiraIssue> {
    if (cloud) {
      let token: string | undefined;
      do {
        const r = await api.get<{ issues: JiraIssue[]; nextPageToken?: string }>("/rest/api/2/search/jql", { jql, fields, expand: "changelog", maxResults: 100, nextPageToken: token });
        yield* r.issues;
        token = r.nextPageToken;
      } while (token);
      return;
    }
    let startAt = 0;
    for (;;) {
      const r = await api.get<{ issues: JiraIssue[]; total: number }>("/rest/api/2/search", { jql, fields, expand: "changelog", maxResults: 100, startAt });
      yield* r.issues;
      startAt += r.issues.length;
      if (r.issues.length === 0 || startAt >= r.total) return;
    }
  }

  private async allComments(api: JsonClient, issue: JiraIssue): Promise<JiraComment[]> {
    const c = issue.fields.comment;
    if (!c || (c.total ?? c.comments.length) <= c.comments.length) return c?.comments ?? [];
    const out: JiraComment[] = [];
    let startAt = 0;
    for (;;) {
      const r = await api.get<{ comments: JiraComment[]; total: number }>(`/rest/api/2/issue/${issue.key}/comment`, { startAt, maxResults: 100 });
      out.push(...r.comments);
      startAt += r.comments.length;
      if (r.comments.length === 0 || startAt >= r.total) return out;
    }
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
