import { matchPath, useLocation, useParams } from "react-router-dom";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, projectHeader, unwrap } from "../api/client";
import { useOrganizations, useProjects, useSources } from "../api/queries";
import { fullId, isFullId, urlId } from "../lib/ids";
import { loadScope, saveScope, type Scope } from "../lib/prefs";

export interface RouteScope extends Scope {
  /** Current page segment (project page or admin page). */
  page?: string;
  admin: boolean;
  /** The address names an organization or project that is not there, or that the caller cannot open. */
  missing?: boolean;
  /** The short ids in the address are still being matched to their organization and project. */
  resolving?: boolean;
}

/** Reads org, project and page from the address; admin pages keep the last scope for the switchers. */
export function scopeFromPath(pathname: string, last: Scope): RouteScope {
  const p = matchPath("/o/:orgId/p/:projectId/:page/*", pathname) ?? matchPath("/o/:orgId/p/:projectId", pathname);
  if (p) {
    const params = p.params as Record<string, string | undefined>;
    return { orgId: params.orgId, projectId: params.projectId, page: params.page ?? "overview", admin: false };
  }
  // The organization's project list works with no project chosen (an empty organization has none).
  const op = matchPath("/o/:orgId/projects", pathname);
  if (op) {
    const orgId = op.params.orgId;
    return { orgId, ...(last.orgId && fullId(orgId, [last.orgId]) && last.projectId ? { projectId: last.projectId } : {}), page: "projects", admin: false };
  }
  const o = matchPath("/o/:orgId", pathname);
  if (o) return { orgId: o.params.orgId, admin: false };
  const a = matchPath("/admin/:page/*", pathname);
  return { ...last, page: a?.params.page, admin: !!a };
}

/**
 * The scope of the page: organization, project and page from the address. Addresses carry short ids
 * (lib/ids.ts); this gives back the full ids, matched among the organizations and projects the caller can
 * see, so pages and API calls never see the short form.
 */
export function useScope(): RouteScope {
  const { pathname } = useLocation();
  const raw = scopeFromPath(pathname, loadScope());
  const fromAddress = !raw.admin && !!raw.orgId;
  const orgs = useOrganizations();
  const orgId = fromAddress ? fullId(raw.orgId, (orgs.data ?? []).map((o) => o.id)) : raw.orgId;
  const projects = useProjects(fromAddress && raw.projectId ? orgId : undefined);
  const projectId = fromAddress && raw.projectId
    ? raw.page === "projects" && !matchPath("/o/:orgId/p/*", pathname)
      ? raw.projectId // the remembered project on an organization's project list
      : fullId(raw.projectId, (projects.data ?? []).map((p) => p.id))
    : raw.projectId;
  const { admin } = raw;
  useEffect(() => {
    if (!admin && orgId && projectId) saveScope({ orgId, projectId });
  }, [orgId, projectId, admin]);
  if (!fromAddress) return raw;
  const wantsProject = !!raw.projectId && !!matchPath("/o/:orgId/p/*", pathname);
  const resolving = orgs.isLoading || (wantsProject && !!orgId && projects.isLoading);
  return { ...raw, orgId, projectId, resolving, missing: !resolving && (!orgId || (wantsProject && !projectId)) };
}

/**
 * The ids a page's address names, as full ids: organization, project and source from the lists already
 * loaded, an item (artifactId) through /resolve. Undefined while a short one is still being matched.
 */
export function useIds() {
  const params = useParams();
  const scope = useScope();
  const sources = useSources(params.sourceId && !isFullId(params.sourceId) ? scope.projectId : undefined);
  const sourceId = params.sourceId && !isFullId(params.sourceId) ? fullId(params.sourceId, (sources.data ?? []).map((s) => s.id)) : params.sourceId;
  const artifactId = useResolved("artifact", scope.projectId, params.artifactId);
  return { ...params, segmentId: params.segmentId, conventionId: params.conventionId, orgId: scope.orgId, projectId: scope.projectId, sourceId, artifactId };
}

/** The full id behind a short id from the address, through /resolve; a full id passes as it is. */
export function useResolved(kind: "source" | "artifact" | "segment" | "job", projectId: string | undefined, key: string | undefined | null) {
  const short = !!key && !isFullId(key);
  const q = useQuery({
    queryKey: ["resolve", projectId, kind, key],
    enabled: short && !!projectId,
    staleTime: Infinity,
    retry: false,
    queryFn: () => unwrap<{ id: string }>(api.GET("/api/v1/resolve", { params: { ...projectHeader(projectId!), query: { kind, id: key! } } } as never)),
  });
  if (!key) return undefined;
  if (!short) return key;
  // Not there (or not readable): a key that matches nothing, so the page shows its own not-found state.
  return q.data?.id ?? (q.isError ? key : undefined);
}

/** The base of a project's pages, with short ids. */
export const projectBase = (orgId: string, projectId: string) => `/o/${urlId(orgId)}/p/${urlId(projectId)}`;

export const projectPath = (orgId: string, projectId: string, page = "overview") => `${projectBase(orgId, projectId)}/${page}`;
