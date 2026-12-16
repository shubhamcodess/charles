import { ErrorText } from "../ui/ErrorText";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { api, unwrap } from "../api/client";
import { useKeys, useServerInfo, useWhoami, type ApiKeyRecord } from "../api/queries";
import { useSession } from "../api/session";
import { absolute, timeAgo } from "../lib/format";
import { CopyField } from "../ui/Copy";
import { ConfirmDelete, Dialog } from "../ui/Dialog";
import { Empty, ErrorState, ListSkeleton, PageHead, PageLink, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { NotFound } from "./NotFound";
import { useIds } from "../shell/useScope";
import { urlId } from "../lib/ids";

type Scope = "read" | "write" | "admin";
const SCOPES: { id: Scope; label: string; help: string }[] = [
  { id: "read", label: "Read", help: "Ask, search and read everything the key may see. Enough for a coding agent." },
  { id: "write", label: "Write", help: "Also record decisions, post to the interview channel, verify and send feedback." },
  { id: "admin", label: "Admin", help: "Also manage the project's sources and run syncs." },
];

/** The project's API keys: one per agent or person, shown once when made, revoked here. */
export function KeysPage() {
  const { projectId, orgId } = useIds();
  const session = useSession();
  const keys = useKeys(session.kind === "operator" ? projectId : undefined);
  const who = useWhoami(projectId);
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<ApiKeyRecord>();
  if (session.kind !== "operator") return <NotFound />;
  const live = (keys.data ?? []).filter((k) => !k.revoked);
  const revoked = (keys.data ?? []).filter((k) => k.revoked);

  return (
    <div className="page">
      <PageHead
        title="API keys"
        desc={<>Keys for {who.data?.project.name ?? "this project"}. An agent or a person uses one to reach this project over MCP or the API. A key is shown once, when it is made.</>}
        actions={<button className="btn primary" onClick={() => setCreating(true)}><Plus className="i" /> New key</button>}
      />
      <div className="tile">
        <div className="listHead">
          <h2>Keys in use</h2>
          {orgId && projectId && <PageLink to={`/o/${urlId(orgId)}/p/${urlId(projectId)}/agent`}>Agent setup</PageLink>}
        </div>
        <div className="screen">
          {keys.isLoading ? (
            <ListSkeleton rows={3} />
          ) : keys.isError ? (
            <ErrorState error={keys.error} what="Keys" onRetry={() => keys.refetch()} />
          ) : live.length === 0 ? (
            <Empty icon={<KeyRound className="i" />} title="No keys yet" action={<button className="btn secondary sm" onClick={() => setCreating(true)}><Plus className="i" /> New key</button>}>
              Make one for each agent or person, so each can be revoked on its own.
            </Empty>
          ) : (
            <table className="tbl">
              <thead>
                <tr><th>Name</th><th>Scopes</th><th className="hideSm">Key starts</th><th>Last used</th><th className="hideSm">Created</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {live.map((k) => (
                  <tr key={k.id}>
                    <td>
                      <b>{k.name}</b>
                      {!!k.principals?.length && <small className="mono">{k.principals.join(", ")}</small>}
                    </td>
                    <td><span className="row tight">{k.scopes.map((s) => <Pill key={s} plain tone={s === "admin" ? "warn" : undefined}>{s}</Pill>)}</span></td>
                    <td className="mono hideSm">{k.prefix}…</td>
                    <td title={absolute(k.lastUsedAt)}>{k.lastUsedAt ? timeAgo(k.lastUsedAt) : "never"}</td>
                    <td className="hideSm" title={absolute(k.createdAt)}>{timeAgo(k.createdAt)}</td>
                    <td className="act"><button className="btn quiet sm" onClick={() => setRevoking(k)}>Revoke</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      {revoked.length > 0 && <p className="note" style={{ marginTop: 12 }}>{revoked.length === 1 ? "1 revoked key is kept for the record; it no longer works." : `${revoked.length} revoked keys are kept for the record; they no longer work.`}</p>}
      {projectId && <CreateKey projectId={projectId} open={creating} onClose={() => setCreating(false)} />}
      <RevokeKey projectId={projectId} k={revoking} onClose={() => setRevoking(undefined)} />
    </div>
  );
}

/** Makes a key and shows it once. Used here and on the agent setup page. */
export function CreateKey({ projectId, open, onClose, defaultName = "", onCreated }: {
  projectId: string; open: boolean; onClose: () => void; defaultName?: string; onCreated?: (key: string, record: ApiKeyRecord) => void;
}) {
  const qc = useQueryClient();
  const server = useServerInfo();
  const central = server.data?.mode === "central";
  const [name, setName] = useState(defaultName);
  const [scopes, setScopes] = useState<Scope[]>(["read"]);
  const [principals, setPrincipals] = useState("");
  const [made, setMade] = useState<{ key: string; record: ApiKeyRecord }>();
  const m = useMutation({
    mutationFn: () =>
      unwrap<{ key: string; record: ApiKeyRecord }>(
        api.POST("/api/v1/admin/projects/{id}/keys", {
          params: { path: { id: projectId } },
          body: { name: name.trim() || "agent", scopes, ...(central ? { principals: principals.split(/[\s,]+/).filter(Boolean) } : {}) },
        }),
      ),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["keys", projectId] });
      setMade(r);
      onCreated?.(r.key, r.record);
    },
  });
  const close = () => {
    m.reset();
    setMade(undefined);
    setName(defaultName);
    setScopes(["read"]);
    setPrincipals("");
    onClose();
  };
  if (made)
    return (
      <Dialog open={open} onClose={close} title={`Key "${made.record.name}" is ready`} actions={<button className="btn primary" onClick={close}>Done, I have copied it</button>}>
        <p className="warnLine"><ShieldAlert className="i" /> Copy it now. It is not stored and cannot be shown again; if it is lost, revoke it and make another.</p>
        <CopyField value={made.key} label="The new API key" secret />
        <p className="note">Give it to the agent as <code className="mono">Authorization: Bearer &lt;key&gt;</code>. Agent setup shows the exact config.</p>
      </Dialog>
    );
  const toggle = (s: Scope) => setScopes((l) => (l.includes(s) ? l.filter((x) => x !== s) : [...l, s]));
  return (
    <Dialog
      open={open}
      onClose={close}
      title="New API key"
      onSubmit={() => scopes.length && m.mutate()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={close}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!scopes.length || m.isPending} aria-busy={m.isPending}>{m.isPending && <span className="spin" />} Create key</button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="keyName">Name</label>
        <input id="keyName" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="claude-code on Asha's laptop" autoFocus maxLength={120} />
        <span className="help">Say who or what uses it, so you know which one to revoke.</span>
      </div>
      <fieldset className="field checks">
        <legend>Scopes</legend>
        {SCOPES.map((s) => (
          <label key={s.id} className="check">
            <input type="checkbox" checked={scopes.includes(s.id)} onChange={() => toggle(s.id)} />
            <span><b>{s.label}</b><small>{s.help}</small></span>
          </label>
        ))}
      </fieldset>
      {central && (
        <div className="field">
          <label htmlFor="keyPrincipals">Principals</label>
          <textarea id="keyPrincipals" className="input area mono" rows={2} value={principals} onChange={(e) => setPrincipals(e.target.value)} placeholder="user:asha group:payments" />
          <span className="help">Who the key speaks for on this shared server: content restricted at its source is shown only to keys with a matching principal (user:, group:, security:, role:, or * for everything).</span>
        </div>
      )}
      {m.isError && <p className="formErr" role="alert"><ErrorText error={m.error} /></p>}
    </Dialog>
  );
}

function RevokeKey({ projectId, k, onClose }: { projectId?: string; k?: ApiKeyRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: (keyId: string) => unwrap(api.DELETE("/api/v1/admin/projects/{id}/keys/{keyId}", { params: { path: { id: projectId!, keyId } } })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["keys", projectId] });
      toast(`Revoked ${k?.name}`);
      onClose();
    },
  });
  return (
    <ConfirmDelete
      open={!!k}
      onClose={() => { m.reset(); onClose(); }}
      title={`Revoke "${k?.name ?? ""}"?`}
      name={k?.name ?? ""}
      typeToConfirm={false}
      confirmLabel="Revoke key"
      busy={m.isPending}
      {...(m.isError ? { error: (m.error as Error).message } : {})}
      onConfirm={() => k && m.mutate(k.id)}
    >
      <p>Anything using the key starting <code className="mono">{k?.prefix}…</code> loses access at once. This cannot be undone; make a new key to give access again.</p>
    </ConfirmDelete>
  );
}
