import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha256, toInstant } from "@kg/core";
import type { CanonicalDocument, Connector, ConnectorContext, ConnectorEvent } from "./types.js";
import { convertFile, convertText, extensionOf, kindForPath, titleFromPath, walk } from "./files.js";

interface FolderCursor {
  /** rel path → content hash */
  files: Record<string, string>;
}

/**
 * A local folder of documents. Text formats are read natively; PDF, Word, PowerPoint and Excel
 * go to the document converter in the perception worker. The cursor holds a hash per file, so a
 * re-run reads every file's bytes but only emits the ones that changed, and reports deletions.
 * Media files are handed to the media steps (Phase 4) and skipped while those are off.
 */
export class FolderConnector implements Connector {
  readonly kind = "folder";

  async *sync(ctx: ConnectorContext, cursor: string | undefined): AsyncIterable<ConnectorEvent> {
    const root = ctx.source.root.path;
    if (!root) throw new Error("folder source needs root.path");
    // A missing root must fail loudly: an empty walk would read as "every file was deleted".
    const info = await stat(root).catch(() => undefined);
    if (!info?.isDirectory()) throw new Error(`folder not found: ${root}`);
    const prev: FolderCursor = cursor ? (JSON.parse(cursor) as FolderCursor) : { files: {} };
    const next: FolderCursor = { files: {} };
    for await (const f of walk(root)) {
      const kind = kindForPath(f.rel);
      if (!kind) continue;
      const bytes = await readFile(f.path);
      const hash = sha256(bytes);
      next.files[f.rel] = hash;
      if (prev.files[f.rel] === hash) continue;
      const doc = await this.read(ctx, f.path, f.rel, bytes, kind, f.mtimeMs);
      if (doc) yield { type: "document", doc };
    }
    for (const rel of Object.keys(prev.files)) if (!(rel in next.files)) yield { type: "deleted", externalId: rel };
    yield { type: "cursor", cursor: JSON.stringify(next) };
  }

  private async read(ctx: ConnectorContext, path: string, rel: string, bytes: Buffer, kind: CanonicalDocument["kind"], mtimeMs: number): Promise<CanonicalDocument | undefined> {
    const base = { externalId: rel, kind, title: titleFromPath(rel), url: `file://${path}`, authors: [], updatedAt: toInstant(new Date(mtimeMs)) };
    if (kind === "image" || kind === "audio" || kind === "video") {
      if (!ctx.media) return undefined;
      return { ...base, blocks: [], mediaPath: path };
    }
    const native = convertText(rel, bytes.toString("utf8"));
    const converted = native ?? (await convertFile(path, ctx.converters, join(ctx.workDir, "figures", sha256(rel).slice(0, 16))).catch((e: unknown) => {
      ctx.log.warn("could not convert file", { file: rel, error: String(e) });
      return undefined;
    }));
    if (!converted) {
      ctx.log.warn("no converter for file", { file: rel, extension: extensionOf(rel) });
      return undefined;
    }
    return { ...base, title: converted.title ?? base.title, blocks: converted.blocks };
  }
}
