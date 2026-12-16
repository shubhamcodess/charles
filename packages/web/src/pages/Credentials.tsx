import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileKey2, Network } from "lucide-react";
import { useState } from "react";
import { api, unwrap } from "../api/client";
import { useCredentials, useSources, type CredentialRecord } from "../api/queries";
import { useSession } from "../api/session";
import { absolute, timeAgo } from "../lib/format";
import type { SecretKind } from "../lib/sources";
import { ConfirmDelete } from "../ui/Dialog";
import { Empty, ErrorState, ListSkeleton, PageHead, PageLink, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { NotFound } from "./NotFound";
import { SOURCE_ICONS } from "./Sources";
import { useIds } from "../shell/useScope";
import { urlId } from "../lib/ids";

export const CREDENTIAL_KINDS: Record<SecretKind, string> = {
  "github-pat": "GitHub token",
  "atlassian-token": "Atlassian Cloud API token",
  "atlassian-pat": "Atlassian Data Center token",
  "mcp-oauth": "MCP sign-in",
  "code-graph-key": "Code graph key",
  other: "Access token",
};

/** Stored tokens and sign-ins: what each is and what uses it. Values are never shown or sent back. */
export function CredentialsPage() {
  const { projectId, orgId } = useIds();
  const session = useSession();
  const creds = useCredentials(session.kind === "operator" ? projectId : undefined);
  const sources = useSources(session.kind === "operator" ? projectId : undefined);
  const [deleting, setDeleting] = useState<CredentialRecord>();
  if (session.kind !== "operator") return <NotFound />;
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const kindOf = (id: string) => sources.data?.find((s) => s.id === id)?.kind;
  const list = creds.data ?? [];
  const unused = list.filter((c) => c.usedBy.length === 0).length;

  return (
    <div className="page">
      <PageHead
        title="Credentials"
        desc="Tokens and sign-ins the project's sources and code-graph pairing use. They are stored encrypted and never shown again; replace one from its source."
      />
      <div className="tile">
        <div className="listHead">
          <h2>{list.length === 1 ? "1 credential" : `${list.length} credentials`}{unused > 0 && <Pill tone="warn">{unused} unused</Pill>}</h2>
          {base && <PageLink to={`${base}/sources`}>Sources</PageLink>}
        </div>
        <div className="screen">
          {creds.isLoading ? (
            <ListSkeleton rows={3} />
          ) : creds.isError ? (
            <ErrorState error={creds.error} what="Credentials" onRetry={() => creds.refetch()} />
          ) : list.length === 0 ? (
            <Empty icon={<FileKey2 className="i" />} title="No credentials stored">
              A token is stored when you add a source that needs one, sign in to an MCP server, or pair a code graph with a key.
            </Empty>
          ) : (
            <table className="tbl">
              <thead>
                <tr><th>Credential</th><th>Used by</th><th className="hideSm">Stored</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {list.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <b>{CREDENTIAL_KINDS[c.kind] ?? c.kind}</b>
                      <small>{c.label}</small>
                    </td>
                    <td>
                      {c.usedBy.length === 0 ? (
                        <span className="muted">Nothing</span>
                      ) : (
                        <span className="usedBy">
                          {c.usedBy.map((u) => {
                            const Icon = u.type === "code-graph" ? Network : SOURCE_ICONS[kindOf(u.id) ?? "folder"];
                            return <span key={`${u.type}:${u.id}`} className="usedItem"><Icon className="i" aria-hidden /> {u.type === "code-graph" ? "Code graph pairing" : u.name}</span>;
                          })}
                        </span>
                      )}
                    </td>
                    <td className="hideSm" title={absolute(c.createdAt)}>{timeAgo(c.createdAt)}</td>
                    <td className="act">
                      {c.usedBy.length === 0 ? (
                        <button className="btn quiet sm" onClick={() => setDeleting(c)}>Delete</button>
                      ) : (
                        <span className="note" title="Remove the source, switch its route or unpair the code graph first">In use</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      <p className="note" style={{ marginTop: 12 }}>A credential in use goes with what uses it: removing a source, switching its route or unpairing the code graph deletes it.</p>
      <DeleteCredential projectId={projectId} c={deleting} onClose={() => setDeleting(undefined)} />
    </div>
  );
}

function DeleteCredential({ projectId, c, onClose }: { projectId?: string; c?: CredentialRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: (id: string) => unwrap(api.DELETE("/api/v1/admin/projects/{id}/credentials/{credentialId}", { params: { path: { id: projectId!, credentialId: id } } })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["credentials", projectId] });
      toast(`Deleted ${c?.label}`);
      onClose();
    },
  });
  return (
    <ConfirmDelete
      open={!!c}
      onClose={() => { m.reset(); onClose(); }}
      title="Delete this credential?"
      name={c?.label ?? ""}
      typeToConfirm={false}
      confirmLabel="Delete credential"
      busy={m.isPending}
      {...(m.isError ? { error: (m.error as Error).message } : {})}
      onConfirm={() => c && m.mutate(c.id)}
    >
      <p style={{ margin: 0 }}><b>{c?.label}</b> ({c ? CREDENTIAL_KINDS[c.kind] ?? c.kind : ""}) is used by nothing. Deleting it removes the encrypted value for good.</p>
    </ConfirmDelete>
  );
}
