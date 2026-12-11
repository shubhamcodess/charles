import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ConvertedDocument, ConvertedSection, DocumentConverter, TranscriptPiece } from "./ports.js";

/**
 * Converters that need no model: Markdown, plain text, HTML, CSV, JSON/YAML and subtitle files.
 * PDF, Word, PowerPoint and Excel go to Docling in the perception worker.
 */

/** Split Markdown into sections by ATX headings, keeping the heading path. Code fences are respected. */
export function markdownSections(markdown: string): { title?: string; sections: ConvertedSection[] } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const sections: ConvertedSection[] = [];
  const path: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let title: string | undefined;

  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) {
      for (const block of splitTables(text)) sections.push({ headingPath: [...path], text: block.text, kind: block.kind });
    }
    buf = [];
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence ? /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line) : null;
    if (m) {
      flush();
      const level = m[1]!.length;
      const heading = m[2]!.trim();
      if (level === 1 && !title) title = heading;
      path.splice(level - 1);
      while (path.length < level - 1) path.push("");
      path.push(heading);
      continue;
    }
    buf.push(line);
  }
  flush();
  return { title, sections: sections.map((s) => ({ ...s, headingPath: s.headingPath.filter(Boolean) })) };
}

/** Pull Markdown tables out as their own blocks so they stay whole. */
function splitTables(text: string): Array<{ text: string; kind: ConvertedSection["kind"] }> {
  const out: Array<{ text: string; kind: ConvertedSection["kind"] }> = [];
  const lines = text.split("\n");
  let cur: string[] = [];
  let curKind: ConvertedSection["kind"] = "text";
  const push = () => {
    const t = cur.join("\n").trim();
    if (t) out.push({ text: t, kind: curKind });
    cur = [];
  };
  for (const line of lines) {
    const isTable = /^\s*\|.*\|\s*$/.test(line);
    const kind = isTable ? "table" : "text";
    if (kind !== curKind && cur.length) push();
    curKind = kind;
    cur.push(line);
  }
  push();
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

/** Minimal HTML to Markdown: headings, paragraphs, list items, tables, code. Scripts and styles dropped. */
export function htmlToMarkdown(html: string): { title?: string; markdown: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  let s = html
    .replace(/<(script|style|head|noscript)[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, l: string, t: string) => `\n${"#".repeat(Number(l))} ${stripTags(t).trim()}\n`);
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, t: string) => `\n\`\`\`\n${stripTags(t)}\n\`\`\`\n`);
  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, row: string) => {
    const cells = [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => stripTags(c[1]!).trim().replace(/\|/g, "\\|"));
    return `\n| ${cells.join(" | ")} |`;
  });
  s = s.replace(/<li[^>]*>/gi, "\n- ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|ul|ol|table|blockquote)>/gi, "\n\n");
  s = decodeEntities(stripTags(s));
  s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title: titleMatch ? decodeEntities(stripTags(titleMatch[1]!)).trim() : undefined, markdown: s };
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

function csvToMarkdown(csv: string): string {
  const rows = csv
    .trim()
    .split(/\r?\n/)
    .map((r) => r.split(",").map((c) => c.trim().replace(/^"|"$/g, "")));
  if (rows.length === 0) return "";
  const [head, ...body] = rows;
  return [`| ${head!.join(" | ")} |`, `| ${head!.map(() => "---").join(" | ")} |`, ...body.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

export class NativeConverter implements DocumentConverter {
  private static readonly EXT = new Set(["md", "markdown", "txt", "text", "html", "htm", "csv", "json", "yaml", "yml", "adoc", "rst"]);

  supports(extension: string): boolean {
    return NativeConverter.EXT.has(extension.toLowerCase());
  }

  async convert(path: string): Promise<ConvertedDocument> {
    const raw = await readFile(path, "utf8");
    const ext = extname(path).slice(1).toLowerCase();
    let markdown: string;
    let title: string | undefined;
    if (ext === "html" || ext === "htm") ({ markdown, title } = htmlToMarkdown(raw));
    else if (ext === "csv") markdown = csvToMarkdown(raw);
    else if (ext === "json" || ext === "yaml" || ext === "yml") markdown = "```" + ext + "\n" + raw + "\n```";
    else markdown = raw;
    const parsed = markdownSections(markdown);
    return { title: title ?? parsed.title ?? basename(path), markdown, sections: parsed.sections, figures: [] };
  }
}

/** Parse WebVTT or SRT subtitles into transcript pieces. Recordings with subtitles skip speech-to-text. */
export function parseSubtitles(content: string): TranscriptPiece[] {
  const toSeconds = (t: string) => {
    const m = /(?:(\d+):)?(\d+):(\d+)[.,](\d+)/.exec(t.trim());
    if (!m) return 0;
    return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4]}`);
  };
  const pieces: TranscriptPiece[] = [];
  for (const block of content.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim() && l.trim() !== "WEBVTT");
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) continue;
    const [a, b] = lines[timeIdx]!.split("-->");
    let text = lines.slice(timeIdx + 1).join(" ").trim();
    let speaker: string | undefined;
    const v = /^<v\s+([^>]+)>(.*)$/.exec(text);
    if (v) {
      speaker = v[1]!.trim();
      text = v[2]!.replace(/<\/v>/g, "").trim();
    } else {
      const sp = /^([A-Z][\w .'-]{0,40}):\s+(.*)$/.exec(text);
      if (sp) {
        speaker = sp[1];
        text = sp[2]!;
      }
    }
    if (text) pieces.push({ start: toSeconds(a!), end: toSeconds(b!), text, ...(speaker ? { speaker } : {}) });
  }
  return pieces;
}
