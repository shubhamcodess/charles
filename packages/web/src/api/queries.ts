import { useQuery } from "@tanstack/react-query";
import { api, ApiError, projectHeader, unwrap, type Health, type Job, type KnowledgeOverview, type Organization, type Paged, type Project, type WhoAmI } from "./client";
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
