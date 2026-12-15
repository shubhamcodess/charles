import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

/**
 * The web UI's built files, served on the API port. Paths under /api and /mcp are never the UI's:
 * those stay the API's, so a missing route there answers JSON, not the app.
 */
export interface UiOptions {
  /** Folder holding the built UI (its index.html and assets/). */
  dir: string;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * The app runs only its own scripts; Radix positions menus with inline styles, so styles may be inline.
 * Media and images come from this origin (signed media links) or from blobs the app makes.
 */
export const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/** True for a path the UI owns: everything but the API, MCP and health routes. */
export function isUiPath(pathname: string): boolean {
  return !/^\/(api|mcp|healthz)(\/|$)/.test(pathname);
}

/**
 * Serves a file from the UI folder, or index.html for an app route (a path with no file extension).
 * Returns false when the UI folder has no index.html, so the caller can fall back.
 */
export async function serveUi(req: IncomingMessage, res: ServerResponse, pathname: string, ui: UiOptions): Promise<boolean> {
  const root = resolve(ui.dir);
  const index = join(root, "index.html");
  if (!(await isFile(index))) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD", "content-type": "application/json" }).end(JSON.stringify({ error: "method not allowed" }));
    return true;
  }

  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    rel = "\0";
  }
  const file = resolve(root, `.${rel}`);
  const inside = file === root || file.startsWith(root + sep);
  if (rel.includes("\0") || !inside) {
    notFound(res);
    return true;
  }

  if (extname(rel) && rel !== "/") {
    // A file was asked for: serve it, or 404. Never index.html for a missing asset.
    if (!(await isFile(file))) {
      notFound(res);
      return true;
    }
    const hashed = rel.startsWith("/assets/");
    const s = await stat(file);
    res.writeHead(200, {
      "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "content-length": s.size,
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
      ...(extname(file) === ".html" ? { "content-security-policy": UI_CSP } : {}),
    });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).pipe(res);
    return true;
  }

  // An app route: the app decides what it shows.
  const html = await readFile(index);
  res.writeHead(200, {
    "content-type": TYPES[".html"]!,
    "content-length": html.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "content-security-policy": UI_CSP,
  });
  res.end(req.method === "HEAD" ? undefined : html);
  return true;
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }).end("not found");
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}
