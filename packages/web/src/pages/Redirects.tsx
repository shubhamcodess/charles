import { Boxes, Building2 } from "lucide-react";
import { Navigate, useParams } from "react-router-dom";
import { useOrganizations, useProjects } from "../api/queries";
import { useSession } from "../api/session";
import { loadScope } from "../lib/prefs";
import { projectPath } from "../shell/useScope";
import { Empty, ErrorState, ListSkeleton, PageHead } from "../ui/States";

/** "/": a project key goes to its project; the operator to the last project used, else the first organization. */
export function RootRedirect() {
  const session = useSession();
  const orgs = useOrganizations();
  if (session.kind === "key") return <Navigate to={projectPath(session.who.project.organizationId, session.who.project.id)} replace />;
  if (orgs.isLoading) return <div className="page"><ListSkeleton rows={3} /></div>;
  if (orgs.isError) return <div className="page"><ErrorState error={orgs.error} what="Organizations" onRetry={() => orgs.refetch()} /></div>;
  const list = orgs.data ?? [];
  const last = loadScope();
  if (last.orgId && last.projectId && list.some((o) => o.id === last.orgId)) return <Navigate to={projectPath(last.orgId, last.projectId)} replace />;
  if (list.length > 0) return <Navigate to={`/o/${encodeURIComponent(list[0]!.id)}`} replace />;
  return (
    <div className="page">
      <PageHead title="Welcome" desc="This server keeps what a software project knows outside its code, and serves it to people and agents." />
      <div className="card">
        <Empty icon={<Building2 className="i" />} title="No organizations yet">
          An organization holds projects, and a project holds the sources that are read together. Creating them here comes in part 6d;
          until then use <code className="mono">kg org create</code> or the API docs.
        </Empty>
      </div>
    </div>
  );
}

/** "/o/:orgId": the last project of this organization, else its first project. */
export function OrgRedirect() {
  const { orgId } = useParams();
  const projects = useProjects(orgId);
  if (projects.isLoading) return <div className="page"><ListSkeleton rows={3} /></div>;
  if (projects.isError) return <div className="page"><ErrorState error={projects.error} what="Projects" onRetry={() => projects.refetch()} /></div>;
  const list = projects.data ?? [];
  const last = loadScope();
  const pick = list.find((p) => p.id === last.projectId) ?? list[0];
  if (pick) return <Navigate to={projectPath(orgId!, pick.id)} replace />;
  return (
    <div className="page">
      <PageHead title="No projects yet" />
      <div className="card">
        <Empty icon={<Boxes className="i" />} title="This organization has no projects">
          A project groups the sources that describe one system. Creating projects here comes in part 6d; until then use{" "}
          <code className="mono">kg project create</code>.
        </Empty>
      </div>
    </div>
  );
}
