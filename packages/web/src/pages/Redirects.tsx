import { Boxes, Building2, Plus } from "lucide-react";
import { useState } from "react";
import { Navigate, useNavigate, useParams } from "react-router-dom";
import { useOrganizations, useProjects } from "../api/queries";
import { useSession } from "../api/session";
import { loadScope } from "../lib/prefs";
import { projectPath } from "../shell/useScope";
import { Empty, ErrorState, ListSkeleton, PageHead } from "../ui/States";
import { CreateOrganization } from "./Organizations";
import { CreateProject } from "./Projects";

/** "/": a project key goes to its project; the operator to the last project used, else the first organization. */
export function RootRedirect() {
  const session = useSession();
  const orgs = useOrganizations();
  const nav = useNavigate();
  const [creating, setCreating] = useState(false);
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
        <Empty
          icon={<Building2 className="i" />}
          title="No organizations yet"
          action={<button className="btn primary" onClick={() => setCreating(true)}><Plus className="i" /> New organization</button>}
        >
          An organization holds projects, and a project holds the sources that are read together. Start with an organization, then add a project to it.
        </Empty>
      </div>
      <CreateOrganization open={creating} onClose={() => setCreating(false)} onCreated={(o) => nav(`/o/${encodeURIComponent(o.id)}`)} />
    </div>
  );
}

/** "/o/:orgId": the last project of this organization, else its first project. */
export function OrgRedirect() {
  const { orgId } = useParams();
  const session = useSession();
  const projects = useProjects(orgId);
  const [creating, setCreating] = useState(false);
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
        <Empty
          icon={<Boxes className="i" />}
          title="This organization has no projects"
          action={session.kind === "operator" && <button className="btn primary" onClick={() => setCreating(true)}><Plus className="i" /> New project</button>}
        >
          A project groups the sources that describe one system, such as a service and its documents, tickets and meetings.
        </Empty>
      </div>
      {orgId && <CreateProject orgId={orgId} open={creating} onClose={() => setCreating(false)} />}
    </div>
  );
}
