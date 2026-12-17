import { htmlToMarkdown, markdownSections } from "@kg/inference";
import { blocksFromConverted } from "./files.js";
import type { DocumentBlock, DocumentReference } from "./types.js";

/**
 * Confluence storage format (XHTML with ac:/ri: macros) → Markdown blocks plus references.
 * Code macros become fenced code, panels keep their body, Jira macros become ticket references,
 * page links become artifact references by title, decision lists are kept and marked.
 */
export function storageToBlocks(storage: string): { blocks: DocumentBlock[]; references: DocumentReference[] } {
  const references: DocumentReference[] = [];
  let s = storage;
  // Code macro bodies.
  s = s.replace(/<ac:structured-macro[^>]*ac:name="(?:code|noformat)"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g, (_, inner: string) => {
    const body = /<ac:plain-text-body><!\[CDATA\[([\s\S]*?)\]\]><\/ac:plain-text-body>/.exec(inner)?.[1] ?? "";
    return `<pre>${escapeHtml(body)}</pre>`;
  });
  // Jira issue macros.
  s = s.replace(/<ac:structured-macro[^>]*ac:name="jira"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g, (_, inner: string) => {
    const key = /<ac:parameter ac:name="key">([^<]+)<\/ac:parameter>/.exec(inner)?.[1];
    if (!key) return "";
    references.push({ type: "ticket", key: key.trim() });
    return ` ${key.trim()} `;
  });
  // Page links.
  s = s.replace(/<ac:link[^>]*>([\s\S]*?)<\/ac:link>/g, (_, inner: string) => {
    const title = /ri:content-title="([^"]+)"/.exec(inner)?.[1];
    const text = /<ac:(?:plain-text-)?link-body>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/ac:(?:plain-text-)?link-body>/.exec(inner)?.[1];
    if (title) references.push({ type: "artifact", externalId: `title:${decodeAttr(title)}`, sourceKind: "confluence" });
    return text ?? (title ? decodeAttr(title) : "");
  });
  s = s.replace(/<a [^>]*href="([^"]+)"[^>]*>/g, (m, href: string) => {
    if (/^https?:/.test(href)) references.push({ type: "url", url: decodeAttr(href) });
    return m;
  });
  // Decision and task lists (Confluence's decision macro renders as ac:task-list / adf decision items).
  s = s.replace(/<ac:adf-node type="decision-item"[^>]*>([\s\S]*?)<\/ac:adf-node>/g, (_, inner: string) => `<p>Decision: ${inner}</p>`);
  s = s.replace(/<ac:task>[\s\S]*?<ac:task-status>(\w+)<\/ac:task-status>[\s\S]*?<ac:task-body>([\s\S]*?)<\/ac:task-body>[\s\S]*?<\/ac:task>/g, (_, st: string, body: string) => `<li>[${st === "complete" ? "x" : " "}] ${body}</li>`);
  // Keep layout bodies and the location of embedded images.
  s = s.replace(/<ac:parameter[^>]*>[\s\S]*?<\/ac:parameter>/g, "");
  s = s.replace(/<ac:image\b([^>]*?)(?:\/>|>([\s\S]*?)<\/ac:image>)/g, (_, attrs: string, body?: string) => {
    const name = /ri:filename="([^"]+)"/.exec(body ?? "")?.[1] ?? /ac:alt="([^"]+)"/.exec(attrs)?.[1];
    return name ? ` [Image: ${escapeHtml(decodeAttr(name))}] ` : " [Image] ";
  });
  s = s.replace(/<\/?(ac|ri):[^>]*>/g, "");
  const md = htmlToMarkdown(s).markdown;
  return { blocks: blocksFromConverted(markdownSections(md)), references };
}

/** Jira wiki markup (v2 API) → Markdown, enough for headings, code, quotes and lists. */
export function wikiToMarkdown(wiki: string): string {
  return wiki
    .replace(/\r\n/g, "\n")
    .replace(/^h([1-6])\.\s+(.*)$/gm, (_, l: string, t: string) => `${"#".repeat(Number(l))} ${t}`)
    .replace(/\{code(?::[^}]*)?\}([\s\S]*?)\{code\}/g, (_, c: string) => "```\n" + c.trim() + "\n```")
    .replace(/\{noformat\}([\s\S]*?)\{noformat\}/g, (_, c: string) => "```\n" + c.trim() + "\n```")
    .replace(/\{quote\}([\s\S]*?)\{quote\}/g, (_, c: string) => c.trim().split("\n").map((l) => `> ${l}`).join("\n"))
    .replace(/^\s*\*\s+/gm, "- ")
    .replace(/^\s*#\s+/gm, "1. ")
    .replace(/\[([^|\]]+)\|([^\]]+)\]/g, "[$1]($2)")
    .replace(/\{color[^}]*\}|\{panel[^}]*\}/g, "");
}

/** Atlassian Document Format (Jira Cloud v3) → plain Markdown. */
export function adfToMarkdown(node: unknown): string {
  const n = node as { type?: string; text?: string; content?: unknown[]; attrs?: Record<string, unknown> } | null;
  if (!n || typeof n !== "object") return "";
  const kids = (sep = "") => (n.content ?? []).map(adfToMarkdown).join(sep);
  switch (n.type) {
    case "text": return n.text ?? "";
    case "paragraph": return kids() + "\n\n";
    case "heading": return `${"#".repeat(Number(n.attrs?.level ?? 1))} ${kids()}\n\n`;
    case "codeBlock": return "```\n" + kids() + "\n```\n\n";
    case "bulletList": return (n.content ?? []).map((c) => `- ${adfToMarkdown(c).trim()}`).join("\n") + "\n\n";
    case "orderedList": return (n.content ?? []).map((c, i) => `${i + 1}. ${adfToMarkdown(c).trim()}`).join("\n") + "\n\n";
    case "hardBreak": return "\n";
    case "mention": return String(n.attrs?.text ?? "");
    case "inlineCard": return String(n.attrs?.url ?? "");
    default: return kids();
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function decodeAttr(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/** Auth header for Atlassian REST: Cloud uses email + API token (Basic), Data Center a PAT (Bearer). */
export function atlassianAuth(secret: string | undefined, baseUrl: string, deployment?: string): Record<string, string> {
  if (!secret) return {};
  const cloud = deployment ? deployment === "cloud" : /\.atlassian\.net/i.test(baseUrl);
  if (cloud) {
    if (!secret.includes(":")) throw new Error("Atlassian Cloud needs the credential as email:api-token");
    return { Authorization: `Basic ${Buffer.from(secret).toString("base64")}` };
  }
  return { Authorization: `Bearer ${secret}` };
}

/** Atlassian query date (CQL/JQL accept "yyyy-MM-dd"); one day of overlap absorbs time zones. */
export function queryDate(iso: string, overlapDays = 1): string {
  const d = new Date(Date.parse(iso) - overlapDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}
