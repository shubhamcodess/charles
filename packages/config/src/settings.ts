import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ConfigError } from "@kg/core";

export interface Settings {
  /** Root for blobs, mirrors, logs and snapshots. */
  dataDir: string;
  neo4j: { uri: string; user: string; password: string; database: string };
  /** 32-byte key, base64. Encrypts stored credentials. */
  masterKey?: string;
  inference: {
    /** Python perception worker (embeddings, Docling, Whisper, OCR, keyframes, decision models). */
    workerUrl: string;
    /** Ollama for the vision and extraction model. */
    ollamaUrl: string;
    /** llama.cpp server with --rerank, or any endpoint speaking its /v1/rerank shape. Empty = use the worker. */
    rerankUrl?: string;
    embedModel: string;
    embedDimensions: number;
    rerankModel: string;
    visionModel: string;
    /** "real" talks to the runtimes above; "fake" uses deterministic in-process stand-ins (tests, CI). */
    mode: "real" | "fake";
  };
  /** Images, recordings and videos. Off skips media files in folders and uploads. */
  media: { enabled: boolean; language?: string };
  http: {
    host: string;
    port: number;
    /**
     * KG_ADMIN_TOKEN: the operator token for the admin routes. Unset, a local server on a loopback
     * address treats requests from this machine as the operator; a central server has no operator.
     */
    adminToken?: string;
    /** KG_PUBLIC_URL: the address people open the server at, for sign-in redirects behind a proxy. */
    publicUrl?: string;
    /**
     * KG_HTTP_PUBLISHED_ON_LOOPBACK=true: the server runs in a container and listens on every container
     * interface, but the host publishes its port on the host's loopback address only (Compose:
     * `127.0.0.1:8790:8790`). A local server may then bind 0.0.0.0 and still count as "this machine only".
     * The setting is a promise about how the container is started; nothing here can check it (D-122).
     */
    publishedOnLoopback: boolean;
  };
  /**
   * "local": one person on their own machine; source permissions are not applied and the server only
   * listens on a loopback address. "central": a shared server; every API key sees only what its
   * principals may read in the source systems.
   */
  mode: "local" | "central";
  /** Where vectors live: next to the graph (default), or a Qdrant server for very large projects. */
  vectors: { backend: "store" | "qdrant"; url: string; apiKey?: string };
  /** Log every tool call (key id, tool, result ids) to dataDir/audit. */
  audit: boolean;
}

type Env = Record<string, string | undefined>;

function num(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new ConfigError(`${name} must be a number, got "${raw}"`);
  return n;
}

function vectorBackend(env: Env): Settings["vectors"] {
  const backend = env.KG_VECTOR_BACKEND ?? "store";
  if (backend !== "store" && backend !== "qdrant") throw new ConfigError(`KG_VECTOR_BACKEND must be store or qdrant, got "${backend}"`);
  return { backend, url: env.KG_QDRANT_URL ?? "http://127.0.0.1:6333", ...(env.KG_QDRANT_API_KEY ? { apiKey: env.KG_QDRANT_API_KEY } : {}) };
}

function adminToken(raw: string): string {
  // Long enough that guessing is hopeless; the value itself never appears in an error.
  if (raw.trim().length < 24) throw new ConfigError("KG_ADMIN_TOKEN must be at least 24 characters (try: openssl rand -hex 24)");
  return raw.trim();
}

function publicUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`KG_PUBLIC_URL must be an http(s) address, got "${raw}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(`KG_PUBLIC_URL must be an http(s) address, got "${raw}"`);
  return u.origin;
}

function serverMode(raw: string | undefined): Settings["mode"] {
  const m = raw ?? "local";
  if (m !== "local" && m !== "central") throw new ConfigError(`KG_MODE must be local or central, got "${m}"`);
  return m;
}

/** Settings from environment variables (prefix KG_). Every value has a laptop-friendly default. */
export function loadSettings(env: Env = process.env): Settings {
  const dataDir = resolve(env.KG_DATA_DIR ?? join(homedir(), ".knowledge-layer"));
  const mode = (env.KG_INFERENCE_MODE ?? "real") as Settings["inference"]["mode"];
  if (mode !== "real" && mode !== "fake") throw new ConfigError(`KG_INFERENCE_MODE must be real or fake`);
  return {
    dataDir,
    neo4j: {
      uri: env.KG_NEO4J_URI ?? "bolt://localhost:7688",
      user: env.KG_NEO4J_USER ?? "neo4j",
      password: env.KG_NEO4J_PASSWORD ?? "change-me-please",
      database: env.KG_NEO4J_DATABASE ?? "neo4j",
    },
    masterKey: env.KG_MASTER_KEY,
    inference: {
      workerUrl: env.KG_WORKER_URL ?? "http://127.0.0.1:8765",
      ollamaUrl: env.KG_OLLAMA_URL ?? "http://127.0.0.1:11434",
      rerankUrl: env.KG_RERANK_URL || undefined,
      embedModel: env.KG_EMBED_MODEL ?? "google/embeddinggemma-2",
      embedDimensions: num(env, "KG_EMBED_DIMENSIONS", 768),
      rerankModel: env.KG_RERANK_MODEL ?? "Qwen/Qwen3-Reranker-0.6B",
      visionModel: env.KG_VISION_MODEL ?? "gemma4:e4b",
      mode,
    },
    // Meetings mix English and Hindi, so the transcriber detects the language unless told otherwise.
    media: { enabled: (env.KG_MEDIA ?? "on") !== "off", ...(env.KG_TRANSCRIBE_LANGUAGE ? { language: env.KG_TRANSCRIBE_LANGUAGE } : {}) },
    http: {
      host: env.KG_HTTP_HOST ?? "127.0.0.1",
      port: num(env, "KG_HTTP_PORT", 8790),
      ...(env.KG_ADMIN_TOKEN ? { adminToken: adminToken(env.KG_ADMIN_TOKEN) } : {}),
      ...(env.KG_PUBLIC_URL ? { publicUrl: publicUrl(env.KG_PUBLIC_URL) } : {}),
      publishedOnLoopback: env.KG_HTTP_PUBLISHED_ON_LOOPBACK === "true",
    },
    mode: serverMode(env.KG_MODE),
    vectors: vectorBackend(env),
    audit: (env.KG_AUDIT ?? "true") !== "false",
  };
}

/** Directory layout under the data directory. */
export function dataPaths(dataDir: string) {
  return {
    blobs: join(dataDir, "blobs", "sha256"),
    mirrors: join(dataDir, "mirrors"),
    uploads: join(dataDir, "uploads"),
    channel: join(dataDir, "channel"),
    snapshots: join(dataDir, "snapshots"),
    audit: join(dataDir, "audit"),
    logs: join(dataDir, "logs"),
    ranking: join(dataDir, "ranking"),
  };
}

export function ensureDataDirs(dataDir: string): ReturnType<typeof dataPaths> {
  const p = dataPaths(dataDir);
  for (const dir of Object.values(p)) mkdirSync(dir, { recursive: true });
  return p;
}
