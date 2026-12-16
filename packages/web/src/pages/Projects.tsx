import { ErrorText } from "../ui/ErrorText";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Boxes, ChevronRight, KeyRound, Network, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, unwrap, type Project } from "../api/client";
import { useOrganizations, useProjectDetail, useProjects } from "../api/queries";
import { useSession } from "../api/session";
import { fmt } from "../lib/format";
import { projectPath, useIds } from "../shell/useScope";
import { ConfirmDelete, Dialog } from "../ui/Dialog";
import { Empty, ErrorState, PageHead, PageLink, Pill, Skeleton } from "../ui/States";
import { useToast } from "../ui/Toast";
import { NotFound } from "./NotFound";
import { RowMenu } from "./Organizations";
import { urlId, shortId } from "../lib/ids";

/** The projects of one organization: open, create, delete. */
export function ProjectsPage() {
  const { orgId, projectId } = useIds();
  const session = useSession();
  const orgs = useOrganizations();
  const projects = useProjects(orgId);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Project>();
  const navigate = useNavigate();
  if (session.kind !== "operator") return <NotFound />;
  const org = orgs.data?.find((o) => o.id === orgId);
  const list = projects.data ?? [];

  return (
    <div className="page">
      <PageHead
        title="Projects"
        desc={<>Projects of {org?.name ?? "this organization"}. A project groups the sources that describe one system, and pairs with one code-graph project.</>}
        actions={<button className="btn primary" onClick={() => setCreating(true)}><Plus className="i" /> New project</button>}
      />
      {projects.isLoading ? (
        <div className="entityGrid">{[0, 1].map((i) => <div key={i} className="card proj"><Skeleton w="50%" /><Skeleton w="70%" h={10} /></div>)}</div>
      ) : projects.isError ? (
        <div className="card"><ErrorState error={projects.error} what="Projects" onRetry={() => projects.refetch()} /></div>
      ) : list.length === 0 ? (
        <div className="card">
          <Empty icon={<Boxes className="i" />} title="No projects yet" action={<button className="btn secondary" onClick={() => setCreating(true)}><Plus className="i" /> New project</button>}>
            Create a project, then add its sources, a key for your agent and the code-graph pairing.
          </Empty>
        </div>
      ) : (
        <div className="entityGrid">
          {list.map((p) => (
            <div key={p.id} className={p.id === projectId ? "card proj current" : "card proj"}>
              <div className="top">
                <span className="ic"><Boxes className="i" /></span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h3><Link className="titleBtn cardName" to={projectPath(orgId!, p.id)}><span>{p.name}</span><ChevronRight className="i" aria-hidden /></Link></h3>
                  <div className="meta">{p.description || <span className="mono" title={p.id}>{shortId(p.id)}</span>}</div>
                </div>
                <RowMenu label={`Actions for ${p.name}`}>
                  <DropdownMenu.Item className="opt" onSelect={() => navigate(projectPath(orgId!, p.id, "keys"))}><KeyRound className="i" /> API keys</DropdownMenu.Item>
                  <DropdownMenu.Item className="opt" onSelect={() => navigate(projectPath(orgId!, p.id, "code-graph"))}><Network className="i" /> Code graph</DropdownMenu.Item>
                  <DropdownMenu.Separator className="menuSep" />
                  <DropdownMenu.Item className="opt bad" onSelect={() => setDeleting(p)}><Trash2 className="i" /> Delete project</DropdownMenu.Item>
                </RowMenu>
              </div>
              <div className="foot">
                {p.codeGraph ? <Pill tone="ok">Code graph paired</Pill> : <Pill plain>No code graph</Pill>}
                {p.id === projectId && <Pill tone="info">Open now</Pill>}
                <span style={{ marginLeft: "auto" }}><PageLink to={projectPath(orgId!, p.id)}>Open</PageLink></span>
              </div>
            </div>
          ))}
        </div>
      )}
      {orgId && <CreateProject orgId={orgId} open={creating} onClose={() => setCreating(false)} onCreated={(p) => navigate(projectPath(orgId, p.id))} />}
      <DeleteProject
        project={deleting}
        onClose={() => setDeleting(undefined)}
        onDeleted={(p) => { if (p.id === projectId) navigate(`/o/${urlId(orgId!)}/projects`, { replace: true }); }}
      />
    </div>
  );
}

export function CreateProject({ orgId, open, onClose, onCreated }: { orgId: string; open: boolean; onClose: () => void; onCreated?: (p: Project) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const m = useMutation({
    mutationFn: () =>
      unwrap<Project>(api.POST("/api/v1/admin/projects", { body: { organizationId: orgId, name: name.trim(), ...(desc.trim() ? { description: desc.trim() } : {}) } })),
    onSuccess: (p) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      toast(`Created ${p.name}`);
      setName("");
      setDesc("");
      onClose();
      onCreated?.(p);
    },
  });
  return (
    <Dialog
      open={open}
      onClose={() => { m.reset(); onClose(); }}
      title="New project"
      onSubmit={() => name.trim() && m.mutate()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!name.trim() || m.isPending} aria-busy={m.isPending}>{m.isPending && <span className="spin" />} Create project</button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="projName">Name</label>
        <input id="projName" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Payments" autoFocus maxLength={120} />
      </div>
      <div className="field">
        <label htmlFor="projDesc">Description</label>
        <textarea id="projDesc" className="input area" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="What the system does and which sources describe it" rows={3} maxLength={500} />
        <span className="help">Optional. Agents see it in the project overview.</span>
      </div>
      {m.isError && <p className="formErr" role="alert"><ErrorText error={m.error} /></p>}
    </Dialog>
  );
}

function DeleteProject({ project, onClose, onDeleted }: { project?: Project; onClose: () => void; onDeleted: (p: Project) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const detail = useProjectDetail(project?.id, !!project);
  const m = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/admin/projects/{id}", { params: { path: { id } } })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      toast(`Deleted ${project?.name}`);
      onDeleted(project!);
      onClose();
    },
  });
  const c = detail.data?.counts;
  const jobs = detail.data ? Object.values(detail.data.jobs).reduce((a, b) => a + b, 0) : 0;
  return (
    <ConfirmDelete
      open={!!project}
      onClose={() => { m.reset(); onClose(); }}
      title={`Delete ${project?.name ?? ""}?`}
      name={project?.name ?? ""}
      confirmLabel="Delete project"
      busy={m.isPending}
      {...(m.isError ? { error: (m.error as Error).message } : {})}
      onConfirm={() => project && m.mutate(project.id)}
    >
      <p>This removes the project and everything in it. It cannot be undone; a snapshot taken first can bring it back.</p>
      {detail.isLoading ? (
        <Skeleton w="70%" />
      ) : c ? (
        <ul className="goes">
          <li><b>{fmt(c.sources)}</b> sources and <b>{fmt(c.segments)}</b> ingested segments</li>
          <li><b>{fmt(c.decisions)}</b> recorded decisions</li>
          <li><b>{fmt(c.keys)}</b> API keys, which stop working at once</li>
          <li><b>{fmt(c.credentials)}</b> stored credentials{project?.codeGraph ? ", including the code-graph key" : ""}</li>
          <li><b>{fmt(jobs)}</b> jobs and the query log</li>
        </ul>
      ) : null}
    </ConfirmDelete>
  );
}
