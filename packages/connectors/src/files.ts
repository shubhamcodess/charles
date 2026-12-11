import { mkdir, readdir, stat } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import type { ArtifactKind } from "@kg/core";
import { htmlToMarkdown, markdownSections, type ConvertedDocument, type DocumentConverter } from "@kg/inference";
import { diagramBlocks, parseDiagram } from "./diagrams.js";
import type { DocumentBlock } from "./types.js";

export const TEXT_EXTENSIONS = new Set(["md", "markdown", "txt", "text", "html", "htm", "adoc", "rst", "csv"]);
export const DIAGRAM_EXTENSIONS = new Set(["drawio", "puml", "plantuml", "mmd", "mermaid"]);
export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "tif", "tiff"]);
export const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "m4a", "aac", "ogg", "flac", "opus"]);
export const VIDEO_EXTENSIONS = new Set(["mp4", "mov", "mkv", "webm", "avi", "m4v"]);
export const SUBTITLE_EXTENSIONS = new Set(["vtt", "srt"]);

export function extensionOf(path: string): string {
  return extname(path).slice(1).toLowerCase();
}

/** Classify a repository or folder file. ADRs are recognised by folder and file-name convention. */
export function kindForPath(path: string): ArtifactKind | undefined {
  const ext = extensionOf(path);
  const p = path.replace(/\\/g, "/").toLowerCase();
  if (DIAGRAM_EXTENSIONS.has(ext)) return "diagram";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (ext === "md" || ext === "markdown" || ext === "adoc" || ext === "rst") {
    if (/(^|\/)(adr|adrs|decisions?|architecture\/decisions)\//.test(p) || /(^|\/)adr[-_]?\d+/.test(p)) return "adr";
    return "document";
  }
  if (TEXT_EXTENSIONS.has(ext)) return "document";
  if (["pdf", "docx", "doc", "pptx", "ppt", "xlsx", "xls", "odt", "rtf"].includes(ext)) return "document";
  return undefined;
}

/** Documentation files worth ingesting from a code repository (not source code: the code graph owns that). */
export function isRepoDoc(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  if (/(^|\/)(node_modules|vendor|dist|build|target|\.git)\//.test(p)) return false;
  if (/(^|\/)(CHANGELOG|LICENSE|NOTICE|COPYING)(\.[a-z]+)?$/i.test(p)) return false;
  const ext = extensionOf(p);
  return ["md", "markdown", "adoc", "rst"].includes(ext) || DIAGRAM_EXTENSIONS.has(ext);
}

export function blocksFromConverted(doc: Pick<ConvertedDocument, "sections">): DocumentBlock[] {
  return doc.sections.map((s) => ({
    headingPath: s.headingPath,
    text: s.text,
    kind: s.kind,
    modality: s.kind === "table" ? "table" : s.kind === "code" ? "code" : "text",
    ...(s.page !== undefined ? { locator: { page: s.page } } : {}),
  }));
}

/** Convert text content that needs no model. Returns undefined for formats that need a converter. */
export function convertText(path: string, content: string): { title?: string; blocks: DocumentBlock[] } | undefined {
  const ext = extensionOf(path);
  if (ext === "html" || ext === "htm") {
    const h = htmlToMarkdown(content);
    const parsed = markdownSections(h.markdown);
    return { title: h.title ?? parsed.title, blocks: blocksFromConverted(parsed) };
  }
  if (["md", "markdown", "txt", "text", "adoc", "rst"].includes(ext)) {
    const md = ext === "adoc" ? content.replace(/^(=+)\s+/gm, (_, eq: string) => "#".repeat(eq.length) + " ") : ext === "rst" ? rstHeadings(content) : content;
    const parsed = markdownSections(md);
    return { title: parsed.title, blocks: blocksFromConverted(parsed) };
  }
  if (DIAGRAM_EXTENSIONS.has(ext)) {
    // Parsed exactly into sentences; the source of text formats stays too, so a search for its syntax still finds it.
    const name = path.split("/").pop() ?? path;
    const model = parseDiagram(name, content);
    const raw: DocumentBlock[] = ext === "drawio" ? [] : [{ headingPath: ["Source"], text: content, kind: "code", modality: "code" }];
    if (!model || (!model.nodes.length && !model.edges.length)) return { blocks: raw.length ? raw : [{ headingPath: [], text: content, kind: "code", modality: "code" }] };
    const title = model.title ?? name.replace(/\.[^.]+$/, "");
    return { ...(model.title ? { title: model.title } : {}), blocks: [...diagramBlocks(model, title), ...raw] };
  }
  return undefined;
}

/** reStructuredText underlined headings → ATX headings (levels by first-seen underline character). */
function rstHeadings(content: string): string {
  const lines = content.split("\n");
  const levels: string[] = [];
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = lines[i + 1];
    if (next && line.trim() && /^([=\-~^"'`#*+])\1{2,}\s*$/.test(next) && next.trim().length >= line.trim().length) {
      const ch = next.trim()[0]!;
      if (!levels.includes(ch)) levels.push(ch);
      out.push(`${"#".repeat(Math.min(levels.indexOf(ch) + 1, 6))} ${line.trim()}`);
      i++;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** Convert a file on disk with the first converter that supports it. */
export async function convertFile(path: string, converters: DocumentConverter[], figuresDir: string): Promise<{ title?: string; blocks: DocumentBlock[] } | undefined> {
  const ext = extensionOf(path);
  const conv = converters.find((c) => c.supports(ext));
  if (!conv) return undefined;
  await mkdir(figuresDir, { recursive: true });
  const doc = await conv.convert(path, figuresDir);
  return { title: doc.title, blocks: blocksFromConverted(doc) };
}

export function titleFromPath(path: string): string {
  return basename(path).replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || basename(path);
}

/** Recursively list files under a directory, skipping hidden folders and build output. */
export async function* walk(root: string, dir = root): AsyncIterable<{ path: string; rel: string; size: number; mtimeMs: number }> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) yield* walk(root, full);
    else if (e.isFile()) {
      const st = await stat(full);
      yield { path: full, rel: relative(root, full).split(sep).join("/"), size: st.size, mtimeMs: st.mtimeMs };
    }
  }
}
