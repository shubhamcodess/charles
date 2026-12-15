import { matchPath, useLocation } from "react-router-dom";
import { useEffect } from "react";
import { loadScope, saveScope, type Scope } from "../lib/prefs";

export interface RouteScope extends Scope {
  /** Current page segment (project page or admin page). */
  page?: string;
  admin: boolean;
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
    return { orgId, ...(last.orgId === orgId && last.projectId ? { projectId: last.projectId } : {}), page: "projects", admin: false };
  }
  const o = matchPath("/o/:orgId", pathname);
  if (o) return { orgId: o.params.orgId, admin: false };
  const a = matchPath("/admin/:page/*", pathname);
  return { ...last, page: a?.params.page, admin: !!a };
}

export function useScope(): RouteScope {
  const { pathname } = useLocation();
  const scope = scopeFromPath(pathname, loadScope());
  const { orgId, projectId, admin } = scope;
  useEffect(() => {
    if (!admin && orgId && projectId) saveScope({ orgId, projectId });
  }, [orgId, projectId, admin]);
  return scope;
}

export const projectPath = (orgId: string, projectId: string, page = "overview") =>
  `/o/${encodeURIComponent(orgId)}/p/${encodeURIComponent(projectId)}/${page}`;
