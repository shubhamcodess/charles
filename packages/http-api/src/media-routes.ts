import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { pipeline as streamPipeline } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NotFoundError, type Viewer } from "@kg/core";
import { VisibilityCheck } from "@kg/ledger";
import { blobPath } from "@kg/pipeline";
import { HANDLED, HttpError, route, type Route } from "./router.js";
import type { HttpApiDeps } from "./server.js";

const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".flac": "audio/flac", ".opus": "audio/ogg",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska",
};

export const contentType = (path: string) => TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

/** How long a signed media link works. A browser's <video> cannot send a key header, so it gets one of these. */
export const LINK_TTL_S = 3600;

/**
 * Signs and checks media links. The secret lives only in this process, so links stop working when
 * the server restarts; the UI asks for a new one, which checks the viewer again.
 */
export class MediaLinks {
  private readonly secret = randomBytes(32);

  sign(id: string, projectId: string, exp: number): string {
    return createHmac("sha256", this.secret).update(`${id}\n${projectId}\n${exp}`).digest("base64url");
  }

  /** The project id the link was issued for, when the signature holds and has not run out. */
  check(id: string, query: URLSearchParams, nowS = Math.floor(Date.now() / 1000)): string | undefined {
    const projectId = query.get("p") ?? "";
    const exp = Number(query.get("exp"));
    const sig = query.get("sig") ?? "";
    if (!projectId || !Number.isInteger(exp) || exp < nowS) return undefined;
    const want = Buffer.from(this.sign(id, projectId, exp));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got) ? projectId : undefined;
  }
}

interface Found {
  blob: string;
  timeStart?: number;
}

/** The media behind a segment (a keyframe, or the recording a transcript moment is from) or an artifact. */
async function findMedia(deps: HttpApiDeps, projectId: string, id: string, viewer: Viewer | undefined): Promise<Found> {
  const vis = new VisibilityCheck(deps.store, viewer);
  if (id.startsWith("seg_")) {
    const s = (await deps.store.getSegments([id]))[0];
    // Another project's segment and one the viewer may not read both look like a missing one.
    if (!s || s.projectId !== projectId || !(await vis.artifactVisible(s.artifactId))) throw new NotFoundError("media", id);
    const a = s.blob ? undefined : await deps.store.getArtifact(s.artifactId);
    const blob = s.blob ?? a?.blob;
    if (!blob) throw new NotFoundError("media", id);
    return { blob, ...(s.locator.timeStart !== undefined ? { timeStart: s.locator.timeStart } : {}) };
  }
  const a = await deps.store.getArtifact(id);
  if (!a || a.projectId !== projectId || !(await vis.artifactVisible(a.id)) || !a.blob) throw new NotFoundError("media", id);
  return { blob: a.blob };
}

/** Serves a file with single-range support, so audio and video can seek. */
export async function serveFile(req: IncomingMessage, res: ServerResponse, path: string, type: string): Promise<void> {
  const size = (await stat(path)).size;
  const base = {
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=300",
    "x-content-type-options": "nosniff",
    // Opened on its own (an SVG, say), the file runs nothing.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  };
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...base, "content-length": size });
    await streamPipeline(createReadStream(path), res);
    return;
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let start = m?.[1] ? Number(m[1]) : NaN;
  let end = m?.[2] ? Number(m[2]) : NaN;
  if (m && !m[1] && m[2]) {
    // "bytes=-500": the last 500 bytes.
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else if (m && m[1] && !m[2]) end = size - 1;
  if (!m || Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
    res.writeHead(416, { ...base, "content-range": `bytes */${size}` }).end();
    return;
  }
  end = Math.min(end, size - 1);
  res.writeHead(206, { ...base, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}` });
  await streamPipeline(createReadStream(path, { start, end }), res);
}

/** Pictures, keyframes and recordings behind citations (6b). */
export function mediaRoutes(deps: HttpApiDeps, links: MediaLinks): Route[] {
  const dataDir = () => {
    if (!deps.dataDir) throw new HttpError(501, "media is not served by this server");
    return deps.dataDir;
  };
  return [
    route(
      "GET",
      "/api/v1/blobs/:id",
      "read",
      {
        tag: "Media",
        summary: "The picture, keyframe or recording behind a segment or artifact, with range requests",
        description: "Pass a segment id (a keyframe, an image region, or a transcript moment, which serves its recording) or an artifact id. Takes a key, or the p, exp and sig of a link from POST /api/v1/blobs/{id}/link instead.",
        query: { p: "string, from a signed link", exp: "number, from a signed link", sig: "string, from a signed link" },
        produces: "the file (image/*, audio/*, video/*), 206 for a Range request",
      },
      async ({ req, res, projectId, viewer, params }) => {
        const root = dataDir();
        const found = await findMedia(deps, projectId, params.id!, viewer);
        let path: string;
        try {
          path = blobPath(root, found.blob);
        } catch {
          throw new NotFoundError("media", params.id!);
        }
        await stat(path).catch(() => {
          throw new NotFoundError("media", params.id!);
        });
        await serveFile(req, res, path, contentType(path));
        return HANDLED;
      },
    ),
    route(
      "POST",
      "/api/v1/blobs/:id/link",
      "read",
      { tag: "Media", summary: "A signed link to the media, for a browser's <img>, <audio> or <video>; a timed segment's link opens at its second (#t=)" },
      async ({ projectId, viewer, params }) => {
        dataDir();
        const found = await findMedia(deps, projectId, params.id!, viewer);
        const exp = Math.floor(Date.now() / 1000) + LINK_TTL_S;
        const q = new URLSearchParams({ p: projectId, exp: String(exp), sig: links.sign(params.id!, projectId, exp) });
        const t = found.timeStart !== undefined ? `#t=${Math.floor(found.timeStart)}` : "";
        return {
          url: `/api/v1/blobs/${encodeURIComponent(params.id!)}?${q}${t}`,
          expiresAt: new Date(exp * 1000).toISOString(),
          contentType: contentType(found.blob),
          ...(found.timeStart !== undefined ? { timeStart: found.timeStart } : {}),
        };
      },
    ),
  ];
}
