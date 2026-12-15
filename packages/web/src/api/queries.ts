import { useQuery } from "@tanstack/react-query";
import { api, ApiError, projectHeader, unwrap, type Health, type Job, type KnowledgeOverview, type Organization, type Paged, type Project, type WhoAmI } from "./client";
import type { SecretKind, SourceRecord } from "../lib/sources";
import { useSession } from "./session";

/** Organizations the signed-in caller can switch between: all of them for the operator, the key's own for a key. */
export function useOrganizations() {
  const s = useSession();
  return useQuery({
    queryKey: ["orgs", s.kind],
    queryFn: async (): Promise<Organization[]> =>
      s.kind === "operator"
        ? unwrap<Organization[]>(api.GET("/api/v1/admin/organizations"))
        : [{ id: s.who.project.organizationId, name: s.who.project.organizationName }],
  });
}

export function useProjects(organizationId?: string) {
  const s = useSession();
  return useQuery({
    queryKey: ["projects", s.kind, organizationId],
    enabled: !!organizationId,
    queryFn: async (): Promise<Project[]> =>
      s.kind === "operator"
        ? unwrap<Project[]>(api.GET("/api/v1/admin/projects", { params: { query: { org: organizationId! } } }))
        : s.who.project.organizationId === organizationId
          ? [{ id: s.who.project.id, name: s.who.project.name, organizationId: s.who.project.organizationId, ...(s.who.project.description ? { description: s.who.project.description } : {}) }]
          : [],
  });
}

/** The project as the caller sees it, with its code-graph pairing. */
export const useWhoami = (projectId?: string) =>
  useQuery({
    queryKey: ["whoami", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<WhoAmI>(api.GET("/api/v1/whoami", { params: projectHeader(projectId!) })),
  });

export const useHealth = () =>
  useQuery({
    queryKey: ["health"],
    refetchInterval: 15_000,
    retry: false,
    queryFn: async (): Promise<Health> => {
      const r = await fetch("/healthz");
      if (!r.ok) throw new ApiError(r.status, `${r.status} ${r.statusText}`, "/healthz");
      return (await r.json()) as Health;
    },
  });

export const useOverview = (projectId?: string) =>
  useQuery({
    queryKey: ["overview", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<KnowledgeOverview>(api.GET("/api/v1/overview", { params: projectHeader(projectId!) })),
  });

export const useJobs = (projectId?: string, limit = 8) =>
  useQuery({
    queryKey: ["jobs", projectId, limit],
    enabled: !!projectId,
    refetchInterval: (q) => ((q.state.data as Paged<Job> | undefined)?.items.some((j) => j.state === "queued" || j.state === "running") ? 3_000 : false),
    queryFn: () => unwrap<Paged<Job>>(api.GET("/api/v1/jobs", { params: { ...projectHeader(projectId!), query: { limit } } })),
  });

// ---- operator: organizations, projects, keys, pairing, server (part 6d) ----------------------------

export interface ServerInfo { mode: "local" | "central"; snapshots: boolean; codeGraphTest: boolean; localPaths: boolean; publicUrl?: string }
export interface ProjectDetail extends Project {
  counts: { sources: number; keys: number; credentials: number; segments: number; decisions: number };
  jobs: Record<string, number>;
}
export interface ApiKeyRecord { id: string; projectId: string; name: string; prefix: string; scopes: Array<"read" | "write" | "admin">; principals?: string[]; createdAt: string; lastUsedAt?: string; revoked?: boolean }

/** Operator only: what the server offers (mode, snapshots, connection test, public address). */
export const useServerInfo = () => {
  const s = useSession();
  return useQuery({
    queryKey: ["server"],
    enabled: s.kind === "operator",
    staleTime: 5 * 60_000,
    queryFn: () => unwrap<ServerInfo>(api.GET("/api/v1/admin/server")),
  });
};

/** Operator only: every project, for counts per organization. */
export const useAllProjects = () =>
  useQuery({ queryKey: ["projects", "operator", "all"], queryFn: () => unwrap<Project[]>(api.GET("/api/v1/admin/projects")) });

export const useProjectDetail = (id?: string, enabled = true) =>
  useQuery({
    queryKey: ["project", id],
    enabled: !!id && enabled,
    queryFn: () => unwrap<ProjectDetail>(api.GET("/api/v1/admin/projects/{id}", { params: { path: { id: id! } } })),
  });

export const useKeys = (projectId?: string) =>
  useQuery({
    queryKey: ["keys", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<ApiKeyRecord[]>(api.GET("/api/v1/admin/projects/{id}/keys", { params: { path: { id: projectId! } } })),
  });

// ---- sources and credentials (part 6e) -------------------------------------------------------------

export interface IngestStatus {
  sources: Array<{ id: string; partialFields: string[]; lastSyncAt: string | null; lastError: string | null; cursor: string | null }>;
  jobs: Array<{ id: string; kind: string; state: string; attempts: number; sourceId?: string; createdAt: string; startedAt?: string; finishedAt?: string; error?: string }>;
}
export interface CredentialRecord {
  id: string;
  kind: SecretKind;
  label: string;
  createdAt: string;
  usedBy: Array<{ type: "source" | "code-graph"; id: string; name: string }>;
}
export type SignInState =
  | { state: "none" }
  | { state: "pending"; at?: string; authorizationUrl?: string; expiresAt?: string }
  | { state: "signed-in"; at: string; tools: string[] }
  | { state: "failed"; at: string; error: string };

export const useSources = (projectId?: string) =>
  useQuery({
    queryKey: ["sources", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<SourceRecord[]>(api.GET("/api/v1/sources", { params: projectHeader(projectId!) })),
  });

/** Queued and running syncs, polled while any is open, so the sources list shows when one ends. */
export const useIngestStatus = (projectId?: string) =>
  useQuery({
    queryKey: ["status", projectId],
    enabled: !!projectId,
    refetchInterval: (q) => ((q.state.data as IngestStatus | undefined)?.jobs.some((j) => j.state === "queued" || j.state === "running") ? 2_000 : 15_000),
    queryFn: () => unwrap<IngestStatus>(api.GET("/api/v1/status", { params: projectHeader(projectId!) })),
  });

export const useCredentials = (projectId?: string) =>
  useQuery({
    queryKey: ["credentials", projectId],
    enabled: !!projectId,
    queryFn: () => unwrap<CredentialRecord[]>(api.GET("/api/v1/admin/projects/{id}/credentials", { params: { path: { id: projectId! } } })),
  });

/** What the caller may do in this project: the operator does everything; a key by its scopes. */
export function useCan(projectId?: string) {
  const s = useSession();
  const scopes = s.kind === "operator" ? ["admin"] : s.who.projectId === projectId || s.who.project.id === projectId ? s.who.scopes : [];
  return { admin: scopes.includes("admin"), write: scopes.includes("admin") || scopes.includes("write") };
}
