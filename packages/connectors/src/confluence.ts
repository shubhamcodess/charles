import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { toInstant } from "@kg/core";
import { JsonClient, SourceCooldown, SourceHttpError } from "./http.js";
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

  async readPage(ctx: ConnectorContext, pageId: string): Promise<CanonicalDocument> {
    const root = ctx.source.root;
    if (!root.baseUrl || singlePageId(root) !== pageId) throw new Error("Page outside configured scope");
    const api = new JsonClient({ baseUrl: root.baseUrl.replace(/\/$/, ""), fetch: ctx.fetch, signal: ctx.signal,
      headers: atlassianAuth(await ctx.secret(), root.baseUrl, root.deployment) });
    const page = await api.get<ConfluencePage>(`/rest/api/content/${pageId}`, { expand: EXPAND });
    assertPageScope(root, page);
    if ((page.type && page.type !== "page") || !page.body?.storage?.value) throw new Error("Page body unavailable");
    return pageDocument(page, [], root.baseUrl, ["comments", "images"]);
  }

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const { baseUrl, deployment } = ctx.source.root;
    if (!baseUrl) throw new Error("confluence source needs root.baseUrl");
    const headers = atlassianAuth(await ctx.secret(), baseUrl, deployment);
    const api = new JsonClient({ baseUrl: baseUrl.replace(/\/$/, ""), fetch: ctx.fetch, signal: ctx.signal, headers });
    const single = singlePageId(ctx.source.root);
    if (single) {
      const page = await api.get<ConfluencePage>(`/rest/api/content/${single}`, { expand: EXPAND });
      assertPageScope(ctx.source.root, page);
      const doc = pageDocument(page, await this.comments(api, single), baseUrl);
      if (ctx.media) await readPageImages(ctx, api, single, doc, headers);
      else if (page.body?.storage?.value.includes("<ac:image")) doc.partialFields = [...(doc.partialFields ?? []), "images"];
      yield { type: "document", doc };
      return;
    }
    const state: Cursor = cursor ? (JSON.parse(cursor) as Cursor) : {};
    const scope = confluenceScopeCql(ctx.source.root);
    const cql = `${scope}${state.lastModified ? ` and lastmodified >= "${queryDate(state.lastModified)}"` : ""} order by lastmodified desc`;
    const backfill = cursor ? undefined : ctx.atlassianBackfill;
    let newest = backfill?.resume?.newest ?? state.lastModified;
    const path = "/rest/api/content/search";
    const document = async (page: ConfluencePage): Promise<ConnectorEvent> => {
      if ((page.type && page.type !== "page") || (ctx.source.root.space && page.space?.key !== ctx.source.root.space) ||
          typeof page.body?.storage?.value !== "string") throw new Error("Incomplete or out-of-scope Confluence page");
      const comments = await this.comments(api, page.id);
      return { type: "document", doc: pageDocument(page, comments, baseUrl) };
    };
    for await (const batch of this.batches<ConfluencePage>(api, path, { cql, expand: EXPAND, limit: 50 }, backfill)) {
      for (const page of batch.results) {
        yield await document(page);
        const when = toInstant(page.version?.when);
        if (when && (!newest || Date.parse(when) > Date.parse(newest))) newest = when;
      }
      if (batch.next) await backfill?.save(batch.next, newest, batch.processed, batch.total);
    }
    if (ctx.deltaOnly && state.lastModified) {
      yield { type: "cursor", cursor: JSON.stringify({ lastModified: newest } satisfies Cursor) };
      return;
    }
    const ids: string[] = [];
    for await (const batch of this.batches<ConfluencePage>(api, path, { cql: `${scope} order by id`, limit: 50 })) {
      for (const page of batch.results) ids.push(`page:${page.id}`);
    }
    if (ctx.missingPages) {
      for (let offset = 0; offset < ids.length; offset += 50) {
        const missing = await ctx.missingPages(ids.slice(offset, offset + 50));
        if (!missing.length) continue;
        if (missing.some(id => !/^page:\d+$/.test(id))) throw new Error("Invalid Confluence inventory id");
        const pending = new Set(missing);
        const repair = `${scope} and id in (${missing.map(id => id.slice(5)).join(",")}) order by id`;
        for await (const batch of this.batches<ConfluencePage>(api, path, { cql: repair, expand: EXPAND, limit: 50 })) {
          for (const page of batch.results) {
            if (!pending.delete(`page:${page.id}`)) throw new Error("Unexpected Confluence recovery page");
            yield await document(page);
          }
        }
        if (pending.size) throw new Error("Incomplete Confluence recovery");
      }
    }
    yield { type: "inventory", externalIds: ids };
    yield { type: "cursor", cursor: JSON.stringify({ lastModified: newest } satisfies Cursor) };
  }

  private async *batches<Entry extends { id: string }>(api: JsonClient, path: string, params: Record<string, string | number>, backfill?: ConnectorContext["atlassianBackfill"]) {
    let cursor = backfill?.resume?.token;
    const tokens = new Set<string>(cursor ? [cursor] : []);
    const seen = new Set<string>();
    const previous = backfill?.resume?.processed ?? 0;
    let total = backfill?.resume?.total;
    for (;;) {
      const start = seen.size;
      const page = await api.get<{ results: Entry[]; size?: number; start?: number; totalSize?: number; _links?: { next?: string } }>(
        path, { ...params, ...(cursor ? { cursor } : { start }) }).catch(error => {
        if (!cursor || !(error instanceof SourceHttpError)) throw error;
        if (cursor === backfill?.resume?.token && error.status >= 400 && error.status < 500 && error.status !== 429) backfill.invalidate();
        throw new Error(`Confluence continuation failed (HTTP ${error.status})`);
      });
      if (!Array.isArray(page.results) || (page.size !== undefined && page.size !== page.results.length) ||
          (!cursor && page.start !== undefined && page.start !== start)) throw new Error("Inconsistent Confluence page");
      for (const record of page.results) {
        if (!record.id || seen.has(String(record.id))) throw new Error("Missing or duplicate Confluence id");
        seen.add(String(record.id));
      }
      const link = page._links?.next;
      const processed = previous + seen.size;
      total ??= page.totalSize;
      if (total !== undefined && (!Number.isSafeInteger(total) || (page.totalSize ?? total) !== total ||
          processed > total || Boolean(link) !== (processed < total))) {
        backfill?.invalidate();
        throw new Error("Incomplete Confluence listing");
      }
      let next: string | undefined;
      if (link) {
        const query = new URL(link, "https://local.invalid").searchParams;
        next = query.get("cursor") || undefined;
        if (!page.results.length || (next ? tokens.has(next) : cursor || query.get("start") !== String(seen.size))) {
          backfill?.invalidate();
          throw new Error("Stalled Confluence pagination");
        }
        if (next) tokens.add(next);
      }
      yield { results: page.results, next, processed, total };
      if (!link) return;
      cursor = next;
    }
  }

  private async comments(api: JsonClient, pageId: string): Promise<ConfluenceComment[]> {
    const out: ConfluenceComment[] = [];
    for await (const batch of this.batches<ConfluenceComment>(api, `/rest/api/content/${encodeURIComponent(pageId)}/child/comment`, { expand: "body.storage,version", depth: "all", limit: 100 })) {
      out.push(...batch.results);
    }
    return out;
  }
}

const imageEvidence = new WeakMap<NonNullable<ConnectorContext["media"]>["processor"], Map<string, string>>();

interface PageAttachment {
  id: string;
  title: string;
  version?: { number: number };
  extensions?: { mediaType?: string; fileSize?: number };
}

async function readPageImages(ctx: ConnectorContext, api: JsonClient, pageId: string, doc: CanonicalDocument, headers: ReturnType<typeof atlassianAuth>): Promise<void> {
  const media = ctx.media;
  if (!media) return;
  const limit = 8 * 1024 * 1024;
  const seen = new Set<string>();
  const partial = () => { doc.partialFields = [...new Set([...(doc.partialFields ?? []), "images"])]; };
  const pending = new Map<string, string[]>();
  for (const block of doc.blocks) {
    if (block.kind === "comment" || block.kind === "code") continue;
    if (block.text.includes("[Image]")) partial();
    for (const match of block.text.matchAll(/\[Image: ([^\]]+)\]/g)) pending.set(match[1]!, block.headingPath);
  }
  if (!pending.size) return;
  const prior = await ctx.priorImages?.(doc.externalId);
  let start = 0;
  let images = 0;
  try {
    for (;;) {
      const batch = await api.get<{ results: PageAttachment[]; _links?: { next?: string } }>(`/rest/api/content/${pageId}/child/attachment`, { start, limit: 25, expand: "version" });
      for (const file of batch.results) {
        if (seen.has(file.id)) return partial();
        seen.add(file.id);
        const mime = file.extensions?.mediaType;
        const parent = pending.get(file.title);
        if (!parent || !mime?.startsWith("image/")) continue;
        if (!["image/png", "image/jpeg", "image/webp"].includes(mime) || (file.extensions?.fileSize ?? 0) > limit || !file.version?.number || !/^\d+$/.test(file.id) || !file.title || /[\\/\r\n]/.test(file.title) || /^\.{1,2}$/.test(file.title)) {
          partial();
          continue;
        }
        if (++images > 8) return partial();
        const version = file.version.number;
        const url = api.url(`/download/attachments/${pageId}/${encodeURIComponent(file.title)}`, { version });
        const response = await ctx.fetch(url, { headers, redirect: "error", signal: ctx.signal });
        if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== mime || !response.body) {
          await response.body?.cancel();
          partial();
          continue;
        }
        const bytes: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > limit) break;
          bytes.push(chunk);
        }
        if (!size || size > limit) { partial(); continue; }
        const data = Buffer.concat(bytes);
        const diagram = /diagram|architecture|workflow|sequence|flowchart/i.test(file.title);
        const key = createHash("sha256").update(JSON.stringify(["image-v1", ctx.source.projectId, ctx.source.id, pageId, file.id, version,
          media.processor.ocrModel ?? media.processor.constructor.name, media.vision.model, diagram])).update(data).digest("hex");
        const cache = imageEvidence.get(media.processor) ?? new Map<string, string>();
        imageEvidence.set(media.processor, cache);
        const append = (text: string, complete = true) => {
          pending.delete(file.title);
          doc.blocks.push({ headingPath: [...parent, `${file.title} (v${version}, id ${file.id})`],
            locator: { path: `page/${pageId}/attachment/${file.id}/version/${version}`, ...(complete ? { imageFingerprint: key } : {}) }, text, modality: "image", standalone: true });
        };
        const cached = prior?.get(key) ?? cache.get(key);
        if (cached) { append(cached); continue; }
        await mkdir(ctx.workDir, { recursive: true });
        const dir = await mkdtemp(join(ctx.workDir, "page-image-"));
        try {
          const path = join(dir, `input.${mime.slice(6)}`);
          await writeFile(path, data);
          const text = (await media.processor.ocr(path)).trim();
          const evidence = text ? [`OCR: ${text}`] : [];
          let complete = true;
          if (!text || diagram) {
            try {
              const description = await media.vision.describe(path);
              if (description.caption.trim()) evidence.push(`Visual interpretation: ${description.caption.trim()}`);
            } catch {
              ctx.signal?.throwIfAborted();
              complete = false;
              partial();
            }
          }
          if (!evidence.length) { partial(); continue; }
          const result = evidence.join("\n\n");
          append(result, complete);
          if (complete && result.length <= 32_768) {
            if (cache.size >= 128) cache.delete(cache.keys().next().value!);
            cache.set(key, result);
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
      if (!pending.size) break;
      if (!batch._links?.next) return partial();
      start += batch.results.length;
      if (!batch.results.length || start >= 250) return partial();
    }
  } catch (error) {
    ctx.signal?.throwIfAborted();
    if (error instanceof SourceCooldown) throw error;
    partial();
  }
}

export function singlePageId(root: Record<string, string>): string | undefined {
  if (!root.scopeMode) return undefined;
  if (!["single", "tree", "space"].includes(root.scopeMode)) throw new Error("Invalid Confluence scope mode");
  if (root.scopeMode === "space") {
    if (!root.space?.trim() || root.pageId) throw new Error("Full space requires a space key and no page id");
    return undefined;
  }
  if (!/^[1-9]\d*$/.test(root.pageId ?? "")) throw new Error("A positive numeric page id is required");
  if (root.scopeMode === "tree") return undefined;
  if (root.label || root.cql) throw new Error("Single page cannot evaluate label or CQL filters");
  return root.pageId;
}

export function assertPageScope(root: Record<string, string>, page: ConfluencePage): void {
  if (String(page.id) !== root.pageId || (root.space && page.space?.key !== root.space)) throw new Error("Page does not match the selected scope");
}

export function confluenceScopeCql(root: Record<string, string>): string {
  if (singlePageId(root)) throw new Error("Single page requires a direct read");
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
  if (!r?.user?.results || !r.group?.results) partialFields = [...new Set([...(partialFields ?? []), "restrictions"])];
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
