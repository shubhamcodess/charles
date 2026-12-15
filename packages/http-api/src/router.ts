import { timingSafeEqual, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ConfigError, ConflictError, ForbiddenError, InputError, NotFoundError, type KeyScope, type Viewer } from "@kg/core";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A handler that wrote the response itself (a file, a download, a page) returns this. */
export const HANDLED = Symbol("handled");

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  /** Empty on operator and public routes, which name their project in the path or body. */
  projectId: string;
  keyName: string;
  viewer: Viewer | undefined;
  /** True when the caller is the operator (token, or open on loopback), not a project key. */
  operator: boolean;
  /** What the caller may do: the key's scopes, or admin for the operator. */
  scopes: KeyScope[];
  params: Record<string, string>;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
}

export type Handler = (c: Ctx) => Promise<unknown>;

/**
 * Who may call a route: a project key with at least this scope (the operator counts as admin when
 * it names a project), the operator only, or anyone (a browser redirect that carries its own proof).
 */
export type Access = KeyScope | "operator" | "public";

/** What the OpenAPI document says about a route. */
export interface RouteDoc {
  summary: string;
  tag: string;
  description?: string;
  query?: Record<string, string>;
  /** JSON body fields: name → "type, description"; a leading `*` marks a required field. */
  body?: Record<string, string>;
  /** A raw upload instead of JSON. */
  upload?: string;
  /** What comes back when it is not JSON. */
  produces?: string;
}

export interface Route {
  method: string;
  path: string;
  pattern: RegExp;
  keys: string[];
  access: Access;
  doc: RouteDoc;
  handler: Handler;
}

export function route(method: string, path: string, access: Access, doc: RouteDoc, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_m, k: string) => (keys.push(k), "([^/]+)"))}$`);
  return { method, path, pattern, keys, access, doc, handler };
}

export async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "body must be a JSON object");
  }
}

export const str = (v: unknown, name: string, required = true): string | undefined => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw new HttpError(400, `${name} must be a string`);
  return v;
};

export const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : typeof v === "string" && v ? v.split(",").map((x) => x.trim()).filter(Boolean) : [];

/** Paging from `limit` and `offset`, bounded so one call never returns an unbounded list. */
export function paging(query: URLSearchParams, fallback = 50, max = 200): { limit: number; offset: number } {
  const limit = Math.min(max, Math.max(1, Math.floor(Number(query.get("limit")) || fallback)));
  const offset = Math.max(0, Math.floor(Number(query.get("offset")) || 0));
  return { limit, offset };
}

export function page<T>(all: T[], p: { limit: number; offset: number }): { items: T[]; total: number; limit: number; offset: number } {
  return { items: all.slice(p.offset, p.offset + p.limit), total: all.length, limit: p.limit, offset: p.offset };
}

export function statusOf(e: unknown): number {
  if (e instanceof HttpError) return e.status;
  if (e instanceof ForbiddenError) return 401;
  if (e instanceof NotFoundError) return 404;
  if (e instanceof ConflictError) return 409;
  if (e instanceof ConfigError || e instanceof InputError) return 400;
  return 500;
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
  if (res.headersSent) return;
  // The pages carry their own inline script and nothing else; no other origin may run code in them.
  res
    .writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self'",
    })
    .end(html);
}

// --- operator --------------------------------------------------------------------------------

export interface OperatorOptions {
  /** KG_ADMIN_TOKEN. When set, the operator must present it. */
  token?: string;
  /**
   * True only when no token is set, the server is on a loopback address and in local mode: then a
   * request from this machine with no key is the operator (the person who started `kg serve`).
   */
  open?: boolean;
  /** Central mode: the operator token manages, but reads content only as a viewer with no principals. */
  central?: boolean;
}

const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i;

/**
 * Open operator access trusts "this machine", so it must not be reachable by a web page: the Host
 * must be a loopback name (a DNS-rebound name is refused) and a browser's Origin, when sent, must be
 * loopback too (a cross-site form post is refused).
 */
export function fromThisMachine(req: IncomingMessage): boolean {
  const host = req.headers.host ?? "";
  if (!LOOPBACK_HOST.test(host)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const o = new URL(origin);
    return (o.protocol === "http:" || o.protocol === "https:") && LOOPBACK_HOST.test(o.host);
  } catch {
    return false;
  }
}

export function presentedCredential(req: IncomingMessage): string | undefined {
  const raw = (req.headers["authorization"] as string | undefined) ?? (req.headers["x-api-key"] as string | undefined);
  const v = raw?.replace(/^Bearer\s+/i, "").trim();
  return v || undefined;
}

function sameSecret(a: string, b: string): boolean {
  // Hash both so the comparison takes the same time whatever the lengths.
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(a), h(b));
}

/** Whether this request is the operator's. */
export function isOperator(req: IncomingMessage, presented: string | undefined, o: OperatorOptions | undefined): boolean {
  if (!o) return false;
  if (o.token) return !!presented && sameSecret(presented, o.token);
  return !!o.open && !presented && fromThisMachine(req);
}

export function operatorRefusal(o: OperatorOptions | undefined): string {
  if (o?.token) return "this route needs the operator token (KG_ADMIN_TOKEN)";
  if (o?.central) return "set KG_ADMIN_TOKEN on the server: central mode has no open operator access";
  return "this route needs the operator token (KG_ADMIN_TOKEN), or a request from this machine to a server on a loopback address";
}
