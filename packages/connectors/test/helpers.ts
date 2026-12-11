import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { now, type Source } from "@kg/core";
import { NativeConverter } from "@kg/inference";
import { silentLogger, type ConnectorContext, type ConnectorEvent, type Connector } from "../src/index.js";

export async function tmp(prefix = "kg-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export function source(kind: Source["kind"], root: Record<string, string>, route: Source["route"] = "rest-token"): Source {
  return { id: "src1", projectId: "p1", kind, name: kind, route, root, schedule: "manual", createdAt: now() };
}

export function ctx(src: Source, opts: Partial<ConnectorContext> = {}): ConnectorContext {
  return { source: src, secret: async () => "user@x.com:tok", workDir: opts.workDir ?? "/tmp/kg-work", converters: [new NativeConverter()], fetch: opts.fetch ?? fetch, log: silentLogger, ...opts };
}

export async function collect(c: Connector, context: ConnectorContext, cursor?: string): Promise<ConnectorEvent[]> {
  const out: ConnectorEvent[] = [];
  for await (const e of c.sync(context, cursor)) out.push(e);
  return out;
}

/** A fetch that answers from a route table: "GET /path" → body or (url) => body. */
export function fakeFetch(routes: Array<[RegExp, (url: URL) => unknown]>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    seen.push(url.pathname + url.search);
    for (const [re, h] of routes) if (re.test(url.pathname)) return new Response(JSON.stringify(h(url)), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

export const docs = (events: ConnectorEvent[]) => events.flatMap((e) => (e.type === "document" ? [e.doc] : []));
export const cursorOf = (events: ConnectorEvent[]) => [...events].reverse().find((e) => e.type === "cursor") as { cursor: string } | undefined;
