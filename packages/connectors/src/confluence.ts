import { toInstant } from "@kg/core";
import { JsonClient } from "./http.js";
import { atlassianAuth, queryDate, storageToBlocks } from "./atlassian-format.js";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent, DocumentBlock } from "./types.js";

export interface ConfluencePage {
  id: string;
  title: string;
  type?: string;
  body?: { storage?: { value: string } };
  version?: { number: number; when: string; by?: { displayName?: string } };
  history?: { createdDate?: string; createdBy?: { displayName?: string } };
  ancestors?: Array<{ id: string; title: string }>;
  space?: { key: string };
  metadata?: { labels?: { results?: Array<{ name: string }> } };
  restrictions?: { read?: { restrictions?: { user?: { results?: Array<{ displayName?: string; accountId?: string; username?: string }> }; group?: { results?: Array<{ name: string }> } } } };
  _links?: { webui?: string; base?: string };
}

export interface ConfluenceComment {
  id: string;
  body?: { storage?: { value: string } };
  version?: { when: string; by?: { displayName?: string } };
}

interface Cursor {
  lastModified?: string;
}

const EXPAND = "body.storage,version,history,ancestors,space,metadata.labels,restrictions.read.restrictions.user,restrictions.read.restrictions.group";

/**
 * Confluence over REST with a token (Cloud: email + API token; Data Center: personal access token).
 * root: { baseUrl, space?, pageId?, label?, cql? (extra filter), deployment? }. Pages are found with CQL (space, ancestor
 * or label), newest first, and re-read when `lastmodified` moved. Each sync also lists page ids so
 * deleted or moved-away pages become tombstones.
 */
export class ConfluenceRestConnector implements Connector {
  readonly kind = "confluence";

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const { baseUrl, deployment } = ctx.source.root;
    if (!baseUrl) throw new Error("confluence source needs root.baseUrl");
    const api = new JsonClient({ baseUrl: baseUrl.replace(/\/$/, ""), fetch: ctx.fetch, signal: ctx.signal, headers: atlassianAuth(await ctx.secret(), baseUrl, deployment) });
    const state: Cursor = cursor ? (JSON.parse(cursor) as Cursor) : {};
    const scope = confluenceScopeCql(ctx.source.root);
    const cql = `${scope}${state.lastModified ? ` and lastmodified >= "${queryDate(state.lastModified)}"` : ""} order by lastmodified desc`;
    let newest = state.lastModified;
    for await (const page of this.search(api, cql, EXPAND)) {
      const comments = await this.comments(api, page.id);
      yield { type: "document", doc: pageDocument(page, comments, baseUrl) };
      const when = page.version?.when;
      if (when && (!newest || when > newest)) newest = when;
    }
    const ids: string[] = [];
    for await (const p of this.search(api, `${scope} order by id`, "")) ids.push(`page:${p.id}`);
    yield { type: "inventory", externalIds: ids };
    yield { type: "cursor", cursor: JSON.stringify({ lastModified: newest } satisfies Cursor) };
  }

  private async *search(api: JsonClient, cql: string, expand: string): AsyncIterable<ConfluencePage> {
    const limit = 50;
    let start = 0;
    for (;;) {
      const r = await api.get<{ results: ConfluencePage[]; size: number; _links?: { next?: string } }>("/rest/api/content/search", { cql, expand: expand || undefined, limit, start });
      yield* r.results;
      if (!r._links?.next || r.results.length === 0) return;
      start += r.results.length;
    }
  }

  private async comments(api: JsonClient, pageId: string): Promise<ConfluenceComment[]> {
    const out: ConfluenceComment[] = [];
    let start = 0;
    for (;;) {
      const r = await api.get<{ results: ConfluenceComment[]; _links?: { next?: string } }>(`/rest/api/content/${pageId}/child/comment`, { expand: "body.storage,version", depth: "all", limit: 100, start });
      out.push(...r.results);
      if (!r._links?.next || r.results.length === 0) return out;
      start += r.results.length;
    }
  }
}

export function confluenceScopeCql(root: Record<string, string>): string {
  const parts: string[] = [];
  if (root.pageId) parts.push(`(id = ${root.pageId} or ancestor = ${root.pageId})`);
  if (root.space) parts.push(`space = "${root.space}"`);
  if (root.label) parts.push(`label = "${root.label}"`);
  if (parts.length === 0) throw new Error("confluence source needs root.space, root.pageId or root.label");
  // Narrows the scope further, e.g. `title ~ "KIP"`; never widens it (it is ANDed with the parts above).
  if (root.cql) parts.push(`(${root.cql})`);
  return `type = page and ${parts.join(" and ")}`;
}

/** One Confluence page (and its comments) as a canonical document. */
export function pageDocument(page: ConfluencePage, comments: ConfluenceComment[], baseUrl: string, partialFields?: string[]): CanonicalDocument {
  const { blocks, references } = storageToBlocks(page.body?.storage?.value ?? "");
  const crumbs = (page.ancestors ?? []).map((a) => a.title);
  const commentBlocks: DocumentBlock[] = comments.flatMap((c) => {
    const text = storageToBlocks(c.body?.storage?.value ?? "").blocks.map((b) => b.text).join("\n\n").trim();
    if (!text) return [];
    const by = c.version?.by?.displayName ?? "someone";
    return [{ headingPath: ["Comments"], text: `${by}: ${text}`, kind: "comment" as const, standalone: true, author: by, at: toInstant(c.version?.when) }];
  });
  const r = page.restrictions?.read?.restrictions;
  const acl = [...(r?.user?.results ?? []).map((u) => `user:${u.accountId ?? u.username ?? u.displayName}`), ...(r?.group?.results ?? []).map((g) => `group:${g.name}`)];
  const web = page._links?.webui ? `${(page._links.base ?? baseUrl).replace(/\/$/, "")}${page._links.webui}` : undefined;
  const authors = [...new Set([page.history?.createdBy?.displayName, page.version?.by?.displayName].filter((x): x is string => Boolean(x)))];
  return {
    externalId: `page:${page.id}`, kind: "page", title: page.title, authors, blocks: [...blocks, ...commentBlocks], references,
    createdAt: toInstant(page.history?.createdDate), updatedAt: toInstant(page.version?.when),
    ...(web ? { url: web } : {}), ...(acl.length ? { acl } : {}), ...(partialFields?.length ? { partialFields } : {}),
    metadata: { space: page.space?.key, version: page.version?.number, breadcrumbs: crumbs, labels: (page.metadata?.labels?.results ?? []).map((l) => l.name) },
  };
}
