import { ErrorText } from "../ui/ErrorText";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Building2, ChevronRight, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { Link } from "react-router-dom";
import { useState } from "react";
import { api, unwrap, type Organization } from "../api/client";
import { useAllProjects, useOrganizations } from "../api/queries";
import { useSession } from "../api/session";
import { absolute, timeAgo } from "../lib/format";
import { ConfirmDelete, Dialog } from "../ui/Dialog";
import { Empty, ErrorState, PageHead, PageLink, Pill, Skeleton } from "../ui/States";
import { useToast } from "../ui/Toast";
import { NotFound } from "./NotFound";
import { urlId, shortId } from "../lib/ids";

/** Organizations: each holds projects. Create one; delete one that has no projects left. */
export function OrganizationsPage() {
  const session = useSession();
  const orgs = useOrganizations();
  const projects = useAllProjects();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Organization>();
  if (session.kind !== "operator") return <NotFound />;

  const count = (id: string) => (projects.data ?? []).filter((p) => p.organizationId === id).length;
  const list = orgs.data ?? [];
  return (
    <div className="page">
      <PageHead
        title="Organizations"
        desc="An organization holds projects; a project holds the sources that are read together."
        actions={<button className="btn primary" onClick={() => setCreating(true)}><Plus className="i" /> New organization</button>}
      />
      {orgs.isLoading ? (
        <div className="entityGrid">{[0, 1, 2].map((i) => <div key={i} className="card proj"><Skeleton w="50%" /><Skeleton w="30%" h={10} /></div>)}</div>
      ) : orgs.isError ? (
        <div className="card"><ErrorState error={orgs.error} what="Organizations" onRetry={() => orgs.refetch()} /></div>
      ) : list.length === 0 ? (
        <div className="card">
          <Empty icon={<Building2 className="i" />} title="No organizations yet" action={<button className="btn secondary" onClick={() => setCreating(true)}><Plus className="i" /> New organization</button>}>
            Create the first one, then add projects to it.
          </Empty>
        </div>
      ) : (
        <div className="entityGrid">
          {list.map((o) => {
            const n = count(o.id);
            return (
              <div key={o.id} className="card proj">
                <div className="top">
                  <span className="ic"><Building2 className="i" /></span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <h3><Link className="titleBtn cardName" to={`/o/${urlId(o.id)}`}><span>{o.name}</span><ChevronRight className="i" aria-hidden /></Link></h3>
                    <div className="meta mono" title={o.id}>{shortId(o.id)}</div>
                  </div>
                  <RowMenu label={`Actions for ${o.name}`}>
                    <DropdownMenu.Item className="opt bad" onSelect={() => setDeleting(o)}>
                      <Trash2 className="i" /> Delete organization
                    </DropdownMenu.Item>
                  </RowMenu>
                </div>
                <div className="foot">
                  <Pill plain>{projects.isLoading ? "…" : `${n} ${n === 1 ? "project" : "projects"}`}</Pill>
                  {o.createdAt && <span className="note" title={absolute(o.createdAt)}>Created {timeAgo(o.createdAt)}</span>}
                  <span style={{ marginLeft: "auto" }}><PageLink to={`/o/${urlId(o.id)}`}>Open</PageLink></span>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <CreateOrganization open={creating} onClose={() => setCreating(false)} />
      <DeleteOrganization org={deleting} projects={deleting ? count(deleting.id) : 0} onClose={() => setDeleting(undefined)} />
    </div>
  );
}

/** The "…" menu at the right of a card or row. */
export function RowMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button className="btn quiet sm icon" aria-label={label}><MoreHorizontal className="i" /></button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu" align="end" sideOffset={4}>{children}</DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function CreateOrganization({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated?: (o: Organization) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const m = useMutation({
    mutationFn: () => unwrap<Organization>(api.POST("/api/v1/admin/organizations", { body: { name: name.trim() } })),
    onSuccess: (o) => {
      qc.invalidateQueries({ queryKey: ["orgs"] });
      toast(`Created ${o.name}`);
      setName("");
      onClose();
      onCreated?.(o);
    },
  });
  return (
    <Dialog
      open={open}
      onClose={() => { m.reset(); onClose(); }}
      title="New organization"
      onSubmit={() => name.trim() && m.mutate()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!name.trim() || m.isPending} aria-busy={m.isPending}>{m.isPending && <span className="spin" />} Create organization</button>
        </>
      }
    >
      <div className={m.isError ? "field err" : "field"}>
        <label htmlFor="orgName">Name</label>
        <input id="orgName" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" autoFocus maxLength={120} />
        {m.isError && <span className="help formErr"><ErrorText error={m.error} /></span>}
      </div>
    </Dialog>
  );
}

function DeleteOrganization({ org, projects, onClose }: { org?: Organization; projects: number; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/admin/organizations/{id}", { params: { path: { id } } })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["orgs"] });
      toast(`Deleted ${org?.name}`);
      onClose();
    },
  });
  if (projects > 0)
    return (
      <Dialog open={!!org} onClose={onClose} title={`${org?.name} still has projects`} actions={<button className="btn primary" onClick={onClose}>Close</button>}>
        <p>Delete its {projects} {projects === 1 ? "project" : "projects"} first. An organization is only deleted when it is empty, so nothing is removed by surprise.</p>
        {org && <PageLink to={`/o/${urlId(org.id)}/projects`} variant="secondary">See its projects</PageLink>}
      </Dialog>
    );
  return (
    <ConfirmDelete
      open={!!org}
      onClose={() => { m.reset(); onClose(); }}
      title={`Delete ${org?.name ?? ""}?`}
      name={org?.name ?? ""}
      typeToConfirm={false}
      confirmLabel="Delete organization"
      busy={m.isPending}
      {...(m.isError ? { error: (m.error as Error).message } : {})}
      onConfirm={() => org && m.mutate(org.id)}
    >
      <p>It has no projects, so only the organization itself goes.</p>
    </ConfirmDelete>
  );
}
