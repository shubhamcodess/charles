import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { unzipSync } from "fflate";
import { sha256, toInstant } from "@kg/core";
import { htmlToMarkdown, markdownSections } from "@kg/inference";
import { blocksFromConverted, extensionOf, walk } from "./files.js";
import { storageToBlocks, wikiToMarkdown } from "./atlassian-format.js";
import { issueDocument, type JiraComment, type JiraIssue } from "./jira.js";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent } from "./types.js";

interface Cursor {
  hash: string;
}

/** Files of an export: a zip, a folder, or a single file. */
export async function readExportFiles(path: string): Promise<Array<{ name: string; data: Uint8Array }>> {
  const st = await stat(path);
  if (st.isDirectory()) {
    const out: Array<{ name: string; data: Uint8Array }> = [];
    for await (const f of walk(path)) out.push({ name: f.rel, data: await readFile(f.path) });
    return out;
  }
  const data = await readFile(path);
  if (extensionOf(path) === "zip") {
    const entries = unzipSync(new Uint8Array(data));
    return Object.entries(entries).filter(([n]) => !n.endsWith("/")).map(([name, d]) => ({ name, data: d }));
  }
  return [{ name: basename(path), data }];
}

const utf8 = (d: Uint8Array) => Buffer.from(d).toString("utf8");

/**
 * Export upload: the user exports a Confluence space or page tree (HTML zip or Word) or Jira issues
 * (CSV or XML) and hands the file over. root: { path, product: "confluence" | "jira", baseUrl? }.
 * The export is a full listing, so pages missing from a newer export become tombstones, and pages
 * keep their ids across exports so only changed pages are re-ingested.
 */
export class ExportUploadConnector implements Connector {
  constructor(readonly kind: "confluence" | "jira") {}

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const { path, baseUrl = "" } = ctx.source.root;
    if (!path) throw new Error("export source needs root.path (zip, folder or file)");
    const files = await readExportFiles(path);
    const hash = sha256(files.map((f) => `${f.name}:${sha256(f.data)}`).sort().join("\n"));
    if (cursor && (JSON.parse(cursor) as Cursor).hash === hash) return;
    const docs = this.kind === "confluence" ? confluenceExport(files, baseUrl) : jiraExport(files, baseUrl);
    for (const doc of docs) yield { type: "document", doc };
    if (this.kind === "jira") {
      yield { type: "entities", entities: docs.map((d) => ({ kind: "ticket" as const, key: String(d.metadata?.key), name: d.title.replace(/^[A-Z0-9_]+-\d+:\s*/, "") })) };
    }
    yield { type: "inventory", externalIds: docs.map((d) => d.externalId) };
    yield { type: "cursor", cursor: JSON.stringify({ hash } satisfies Cursor) };
  }
}

// --- Confluence -----------------------------------------------------------------------------

/** Confluence HTML export (index.html + Title_12345.html pages) or Word (.doc MIME HTML) exports. */
export function confluenceExport(files: Array<{ name: string; data: Uint8Array }>, baseUrl: string): CanonicalDocument[] {
  const docs: CanonicalDocument[] = [];
  for (const f of files) {
    const ext = extensionOf(f.name);
    if (ext !== "html" && ext !== "htm" && ext !== "doc") continue;
    if (/(^|\/)index\.html?$/i.test(f.name)) continue;
    let html = utf8(f.data);
    if (ext === "doc") html = mimeHtml(html);
    if (!html.includes("<")) continue;
    const id = /_(\d+)\.html?$/.exec(f.name)?.[1] ?? /ajs-page-id"\s+content="(\d+)"/.exec(html)?.[1] ?? /pageId=(\d+)/.exec(html)?.[1];
    const title = cleanTitle(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? basename(f.name).replace(/(_\d+)?\.[^.]+$/, ""));
    const crumbs = [...(/<div id="breadcrumb-section">([\s\S]*?)<\/div>/i.exec(html)?.[1] ?? "").matchAll(/<a(?:\s[^>]*)?>([\s\S]*?)<\/a>/g)].map((m) => strip(m[1]!)).filter(Boolean);
    const main = /<div id="main-content"[^>]*>([\s\S]*?)<\/div>\s*(?:<div class="pageSection|<div id="footer|<\/div>\s*<\/div>\s*<div id="footer)/i.exec(html)?.[1] ?? html;
    const author = /Created by <span class='author'>\s*([^<]+?)\s*<\/span>/i.exec(html)?.[1];
    const updated = /last (?:updated|modified) (?:by [^,<]+, )?on ([A-Za-z]+ \d{1,2}, \d{4})/i.exec(html)?.[1];
    const { blocks, references } = /<ac:/.test(main) ? storageToBlocks(main) : { blocks: blocksFromConverted(markdownSections(htmlToMarkdown(main).markdown)), references: [] };
    docs.push({
      externalId: id ? `page:${id}` : `export:${f.name}`, kind: "page", title, authors: author ? [author] : [], blocks, references,
      ...(id && baseUrl ? { url: `${baseUrl.replace(/\/$/, "")}/pages/viewpage.action?pageId=${id}` } : {}),
      ...(updated ? { updatedAt: toInstant(updated) } : {}),
      partialFields: ["comments", "restrictions"],
      metadata: { breadcrumbs: crumbs.slice(0, -1), exportFile: f.name },
    });
  }
  return docs;
}

function cleanTitle(t: string): string {
  return strip(t).replace(/^[^:]+ : /, "").trim();
}
const strip = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

/** Word exports from Confluence are MIME HTML; take the HTML part and undo quoted-printable. */
function mimeHtml(raw: string): string {
  const part = /Content-Type:\s*text\/html[\s\S]*?\r?\n\r?\n([\s\S]*?)(?:\r?\n------=|$)/i.exec(raw)?.[1] ?? raw;
  return /quoted-printable/i.test(raw) ? part.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) : part;
}

// --- Jira -----------------------------------------------------------------------------------

export function jiraExport(files: Array<{ name: string; data: Uint8Array }>, baseUrl: string): CanonicalDocument[] {
  const docs: CanonicalDocument[] = [];
  for (const f of files) {
    const ext = extensionOf(f.name);
    if (ext === "csv") docs.push(...jiraCsv(utf8(f.data), baseUrl));
    else if (ext === "xml") docs.push(...jiraXml(utf8(f.data), baseUrl));
  }
  return docs;
}

/** RFC 4180 CSV with quoted, multi-line fields. Returns rows of cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

/** Jira's CSV export: one row per issue; repeated "Comment" columns hold "date;author;body". */
function jiraCsv(text: string, baseUrl: string): CanonicalDocument[] {
  const [head, ...rows] = parseCsv(text.replace(/^﻿/, ""));
  if (!head) return [];
  const col = (name: string) => head.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
  const commentCols = head.map((h, i) => (h.trim() === "Comment" ? i : -1)).filter((i) => i >= 0);
  const get = (r: string[], name: string) => {
    const i = col(name);
    return i >= 0 ? r[i]?.trim() || undefined : undefined;
  };
  return rows.flatMap((r) => {
    const key = get(r, "Issue key");
    if (!key) return [];
    const comments: JiraComment[] = commentCols.map((i) => r[i]?.trim()).filter((c): c is string => Boolean(c)).map((c, n) => {
      const [date, author, ...rest] = c.split(";");
      return { id: `${key}-c${n}`, created: toInstant(date) ?? "", author: { displayName: author }, body: rest.join(";") };
    });
    const issue: JiraIssue = {
      key,
      fields: {
        summary: get(r, "Summary") ?? key, description: get(r, "Description"), issuetype: optName(get(r, "Issue Type")), status: optName(get(r, "Status")),
        resolution: optName(get(r, "Resolution")) ?? null, priority: optName(get(r, "Priority")), created: toInstant(get(r, "Created")), updated: toInstant(get(r, "Updated")), resolutiondate: toInstant(get(r, "Resolved")) ?? null,
        reporter: { displayName: get(r, "Reporter") }, assignee: { displayName: get(r, "Assignee") },
        labels: head.map((h, i) => (h.trim() === "Labels" ? r[i]?.trim() : "")).filter((x): x is string => Boolean(x)),
        components: head.map((h, i) => (h.trim() === "Component/s" ? r[i]?.trim() : "")).filter((x): x is string => Boolean(x)).map((name) => ({ name })),
        ...(get(r, "Parent") ? { parent: { key: get(r, "Parent")! } } : {}),
      },
    };
    return [issueDocument(issue, comments, baseUrl, ["changelog"])];
  });
}

const optName = (name: string | undefined) => (name ? { name } : undefined);

/** Jira's XML (RSS) export. */
function jiraXml(xml: string, baseUrl: string): CanonicalDocument[] {
  const tag = (s: string, t: string) => {
    const m = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`).exec(s);
    return m ? decodeXml(m[1]!).trim() : undefined;
  };
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].flatMap((m) => {
    const item = m[1]!;
    const key = tag(item, "key");
    if (!key) return [];
    const comments: JiraComment[] = [...item.matchAll(/<comment\s+([^>]*)>([\s\S]*?)<\/comment>/g)].map((c, n) => ({
      id: /id="([^"]+)"/.exec(c[1]!)?.[1] ?? `${key}-c${n}`,
      author: { displayName: /author="([^"]+)"/.exec(c[1]!)?.[1] },
      created: toInstant(/created="([^"]+)"/.exec(c[1]!)?.[1]) ?? "",
      body: htmlToMarkdown(decodeXml(c[2]!)).markdown,
    }));
    const issue: JiraIssue = {
      key,
      fields: {
        summary: tag(item, "summary") ?? key, description: htmlToMarkdown(tag(item, "description") ?? "").markdown, issuetype: optName(tag(item, "type")),
        status: optName(tag(item, "status")), resolution: optName(tag(item, "resolution")) ?? null, priority: optName(tag(item, "priority")),
        created: toInstant(tag(item, "created")), updated: toInstant(tag(item, "updated")), resolutiondate: toInstant(tag(item, "resolved")) ?? null, reporter: { displayName: tag(item, "reporter") }, assignee: { displayName: tag(item, "assignee") },
        labels: [...item.matchAll(/<label>([^<]+)<\/label>/g)].map((l) => l[1]!), components: [...item.matchAll(/<component>([^<]+)<\/component>/g)].map((c) => ({ name: c[1]! })),
        ...(tag(item, "parent") ? { parent: { key: tag(item, "parent")! } } : {}),
      },
    };
    return [issueDocument(issue, comments, baseUrl, ["changelog"])];
  });
}

function decodeXml(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

