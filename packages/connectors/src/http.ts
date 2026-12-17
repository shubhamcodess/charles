import { setTimeout as delay } from "node:timers/promises";

export class SourceHttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`HTTP ${status} from ${redactUrl(url)}: ${body.slice(0, 300)}`);
  }
}

/** Strip query strings with secrets from URLs before they reach logs or errors. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/token|key|secret|password|sig/i.test(k)) u.searchParams.set(k, "***");
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return url;
  }
}

export interface JsonClientOptions {
  baseUrl: string;
  headers: Record<string, string>;
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** Retries for 429 and 5xx, with backoff honouring Retry-After. */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export function retryDelay(headers: Headers, now = Date.now()): number {
  const after = headers.get("retry-after")?.trim();
  const reset = Date.parse(headers.get("x-ratelimit-reset") ?? "");
  const wait = after && /^\d+(\.\d+)?$/.test(after) ? Math.ceil(Number(after) * 1000) : Date.parse(after ?? "") - now;
  return Math.max(0, Number.isFinite(wait) ? wait : 0, Number.isFinite(reset) ? reset - now : 0);
}

export class SourceCooldown extends Error {
  constructor(readonly notBefore: string) {
    super(`Source throttled until ${notBefore}`);
  }
}

/** Small JSON client with retry on 429/5xx. Every source API goes through it. */
export class JsonClient {
  constructor(private readonly o: JsonClientOptions) {}

  url(path: string, query?: Record<string, string | number | undefined>): string {
    const u = new URL(path.startsWith("http") ? path : this.o.baseUrl.replace(/\/$/, "") + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  async get<T>(path: string, query?: Record<string, string | number | undefined>, accept = "application/json"): Promise<T> {
    const res = await this.raw(this.url(path, query), { headers: { Accept: accept } });
    return (accept.includes("json") ? res.json() : res.text()) as Promise<T>;
  }

  async getWithHeaders<T>(path: string, query?: Record<string, string | number | undefined>): Promise<{ body: T; headers: Headers }> {
    const res = await this.raw(this.url(path, query), { headers: { Accept: "application/json" } });
    return { body: (await res.json()) as T, headers: res.headers };
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    const res = await this.raw(this.url(path), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
    return (await res.json()) as T;
  }

  private async raw(url: string, init: RequestInit): Promise<Response> {
    const retries = this.o.retries ?? 4;
    const sleep = this.o.sleep ?? ((ms: number) => delay(ms, undefined, { signal: this.o.signal }));
    for (let attempt = 0; ; attempt++) {
      this.o.signal?.throwIfAborted();
      const res = await this.o.fetch(url, { ...init, headers: { ...this.o.headers, ...(init.headers as Record<string, string>) }, signal: this.o.signal });
      if (res.ok) return res;
      const retryable = !init.method && (res.status === 429 || res.status >= 500);
      if (!retryable || attempt >= retries) throw new SourceHttpError(res.status, url, await res.text().catch(() => ""));
      const wait = retryDelay(res.headers) || 500 * 2 ** attempt;
      await res.body?.cancel();
      if (wait > 60_000) throw new SourceCooldown(new Date(Date.now() + wait).toISOString());
      await sleep(wait);
    }
  }
}

/** Parse an RFC 5988 Link header and return the rel="next" URL. */
export function nextLink(header: string | null): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (m) return m[1];
  }
  return undefined;
}
