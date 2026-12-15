import createClient, { type Middleware } from "openapi-fetch";
import type { paths } from "./schema";

/**
 * The credential for /api/**: the operator token (KG_ADMIN_TOKEN) or a project key. Kept for this
 * browser tab only. Empty when this machine is the operator on a local server with no token set.
 */
const TOKEN_KEY = "kg.token";
export const getToken = () => sessionStorage.getItem(TOKEN_KEY) ?? "";
export const setToken = (t: string) => (t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY));

/** Fired when the API answers 401, so the app can show the sign-in screen again. */
export const AUTH_EVENT = "kg:unauthorized";

export class ApiError extends Error {
  constructor(public status: number, message: string, public path: string) {
    super(message);
  }
}

export const authHeader = (token: string): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {});

const auth: Middleware = {
  onRequest({ request }) {
    const t = getToken();
    if (t) request.headers.set("Authorization", `Bearer ${t}`);
    return request;
  },
  onResponse({ response }) {
    if (response.status === 401) window.dispatchEvent(new Event(AUTH_EVENT));
    return response;
  },
};

export const api = createClient<paths>({ baseUrl: "" });
api.use(auth);

/** Unwraps an openapi-fetch result: returns data, or throws an ApiError with the server's message. */
export async function unwrap<T>(p: Promise<{ data?: unknown; error?: unknown; response: Response }>): Promise<T> {
  const { data, error, response } = await p;
  if (!response.ok || error !== undefined) {
    const fromBody =
      error && typeof error === "object" && "error" in error ? String((error as { error: unknown }).error) : typeof error === "string" ? error : "";
    const msg = fromBody || `${response.status} ${response.statusText}`;
    throw new ApiError(response.status, msg, new URL(response.url, location.href).pathname);
  }
  return data as T;
}

/** The header that names the project when the operator calls a project route. A project key ignores it. */
export const projectHeader = (projectId: string) => ({ header: { "x-kg-project": projectId } });

// ---- who is signed in -----------------------------------------------------------------------------

export interface WhoAmI {
  projectId: string;
  keyName: string;
  operator: boolean;
  scopes: Array<"read" | "write" | "admin">;
  principals?: string[];
  project: { id: string; name: string; description?: string; organizationId: string; organizationName: string };
  codeGraph: { url: string; remoteProjectId?: string } | null;
}

/**
 * The operator manages every organization and project; a project key sees its own project only.
 * `open` means no token was needed (a local server, this machine).
 */
export type Session = { kind: "operator"; open: boolean } | { kind: "key"; who: WhoAmI };

/**
 * Finds out what a token (or no token) may do, without storing it. Resolves undefined when the server
 * refuses it; rejects when the server does not answer.
 */
export async function probeSession(token: string): Promise<Session | undefined> {
  const op = await fetch("/api/v1/admin/organizations", { headers: authHeader(token) });
  if (op.ok) return { kind: "operator", open: !token };
  if (op.status >= 500) throw new ApiError(op.status, `the server answered ${op.status}`, "/api/v1/admin/organizations");
  if (!token) return undefined;
  const who = await fetch("/api/v1/whoami", { headers: authHeader(token) });
  if (who.ok) return { kind: "key", who: (await who.json()) as WhoAmI };
  if (who.status >= 500) throw new ApiError(who.status, `the server answered ${who.status}`, "/api/v1/whoami");
  return undefined;
}

// ---- shapes of the routes the shell reads ---------------------------------------------------------

export interface Organization { id: string; name: string; createdAt?: string }
export interface Project { id: string; organizationId: string; name: string; description?: string; codeGraph?: { url: string; remoteProjectId?: string; hasKey: boolean } }
export interface Health { ok: boolean; version: string }

export interface OverviewSource { id: string; kind: string; name: string; route: string; lastSyncAt?: string; lastError?: string }
export interface KnowledgeOverview {
  project: { id: string; name?: string; description?: string };
  codeGraph: { paired: boolean; url?: string; remoteProjectId?: string };
  segments?: number;
  artifactsByKind: Record<string, { count: number; newest?: string }>;
  repositories: string[];
  sources: OverviewSource[];
  decisions: { current: number };
  openQuestions: { count: number; byKind?: Record<string, number> };
}

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled";
export interface Job {
  id: string; kind: string; state: JobState; attempts: number; error?: string;
  createdAt: string; startedAt?: string; finishedAt?: string; notBefore?: string; leaseUntil?: string;
  priority?: number; heavy?: boolean; heartbeatAt?: string;
  payload: { sourceId?: string; doc?: { title?: string; externalId?: string }; [k: string]: unknown };
}
export interface Paged<T> { items: T[]; total: number; limit: number; offset: number }
