import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretBox } from "@kg/config";
import { Admin } from "@kg/admin";
import { HashingEmbedder, HeuristicDecisionModel, LexicalReranker } from "@kg/inference";
import { Ledger, Verifier } from "@kg/ledger";
import { MemoryStore } from "@kg/store";
import { JobRunner } from "@kg/pipeline";
import { Ranker } from "@kg/ranking";
import { createHttpApi, type HttpApiDeps } from "../src/index.js";

export const TOKEN = "operator-token-0123456789abcdef";

export interface TestServer {
  base: string;
  server: Server;
  store: MemoryStore;
  admin: Admin;
  runner: JobRunner;
  dataDir: string;
  close: () => Promise<void>;
}

/** A server over a memory store; `extra` sets the operator, media and the rest per test. */
export async function startServer(extra: Partial<HttpApiDeps> = {}, opts: { central?: boolean } = {}): Promise<TestServer> {
  const store = new MemoryStore();
  await store.init();
  const admin = new Admin(store, new SecretBox(SecretBox.generateKey()), { enforcePermissions: !!opts.central });
  const embedder = new HashingEmbedder(64);
  const ranker = new Ranker({ store, embedder, reranker: new LexicalReranker(), decisions: new HeuristicDecisionModel() });
  const runner = new JobRunner(store);
  const dataDir = await mkdtemp(join(tmpdir(), "kg-data-"));
  const server = createHttpApi({ store, ranker, admin, jobs: runner, ledger: new Ledger(store, embedder), verifier: new Verifier({ store }), uploadsDir: join(dataDir, "uploads"), ...extra });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, server, store, admin, runner, dataDir, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export interface Call {
  status: number;
  json: any;
  text: string;
  headers: Headers;
}

export function caller(base: string) {
  return async (method: string, path: string, opts: { key?: string; body?: unknown; headers?: Record<string, string>; raw?: Buffer } = {}): Promise<Call> => {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.headers ?? {}),
      },
      ...(opts.raw ? { body: opts.raw } : opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  };
}
