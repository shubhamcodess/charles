import { ErrorText } from "../ui/ErrorText";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Network, PlugZap, XCircle } from "lucide-react";
import { useState } from "react";
import { useParams } from "react-router-dom";
import { api, unwrap, type Project } from "../api/client";
import { useProjectDetail, useServerInfo } from "../api/queries";
import { useSession } from "../api/session";
import { codeGraphUiUrl } from "../lib/format";
import { CopyField } from "../ui/Copy";
import { ConfirmDelete } from "../ui/Dialog";
import { ErrorState, ExternalLink, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { NotFound } from "./NotFound";

type TestResult = { ok: true; repositories?: number; sample?: string[] } | { ok: false; error: string };

/** The project's pairing with a code graph: pair, test, open, unpair. */
export function CodeGraphPage() {
  const { projectId } = useParams();
  const session = useSession();
  const detail = useProjectDetail(projectId, session.kind === "operator");
  if (session.kind !== "operator") return <NotFound />;
  const p = detail.data;
  return (
    <div className="page">
      <PageHead
        title="Code graph"
        desc="Pair this project with a project on the code graph server, so answers can point at the code that a document or decision is about, and agents get both from one setup."
      />
      {detail.isLoading ? (
        <div className="tile"><ListSkeleton rows={3} /></div>
      ) : detail.isError || !p ? (
        <div className="tile"><ErrorState error={detail.error} what="The pairing" onRetry={() => detail.refetch()} /></div>
      ) : p.codeGraph ? (
        <Paired project={p} />
      ) : (
        <PairForm projectId={p.id} />
      )}
    </div>
  );
}

function Paired({ project }: { project: Project }) {
  const qc = useQueryClient();
  const toast = useToast();
  const server = useServerInfo();
  const cg = project.codeGraph!;
  const ui = codeGraphUiUrl(cg.url);
  const [unpairing, setUnpairing] = useState(false);
  const [result, setResult] = useState<TestResult>();
  const test = useMutation({
    mutationFn: () => unwrap<TestResult>(api.POST("/api/v1/admin/projects/{id}/code-graph/test", { params: { path: { id: project.id } } })),
    onSuccess: setResult,
    onError: (e) => setResult({ ok: false, error: (e as Error).message }),
  });
  const unpair = useMutation({
    mutationFn: () => unwrap(api.DELETE("/api/v1/admin/projects/{id}/code-graph", { params: { path: { id: project.id } } })),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["project", project.id] });
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["whoami"] });
      toast("Code graph unpaired");
      setUnpairing(false);
    },
  });
  return (
    <>
      <div className="tile">
        <div className="listHead">
          <h2>Paired</h2>
          <span className="row tight">
            <Pill tone="ok">Paired</Pill>
            <Pill plain>{cg.hasKey ? "Key stored, encrypted" : "No key stored"}</Pill>
          </span>
        </div>
        <dl className="facts">
          <dt>MCP address</dt>
          <dd><CopyField value={cg.url} label="Code graph MCP address" /></dd>
          <dt>Code graph project</dt>
          <dd>{cg.remoteProjectId ? <CopyField value={cg.remoteProjectId} label="Code graph project id" /> : <span className="muted">The key's own project</span>}</dd>
        </dl>
        <div className="row" style={{ marginTop: 16 }}>
          {server.data?.codeGraphTest !== false && (
            <button className="btn secondary" onClick={() => test.mutate()} disabled={test.isPending} aria-busy={test.isPending}>
              {test.isPending ? <span className="spin" /> : <PlugZap className="i" />} Test connection
            </button>
          )}
          {ui && <ExternalLink href={ui}>Open the code graph</ExternalLink>}
          <span className="grow" />
          <button className="btn quiet" onClick={() => setUnpairing(true)}>Unpair</button>
        </div>
        {result && (
          <div className={`result ${result.ok ? "ok" : "bad"}`} role="status">
            {result.ok ? <CheckCircle2 className="i" /> : <XCircle className="i" />}
            <div>
              {result.ok ? (
                <>
                  <b>Connected.</b>{" "}
                  {typeof result.repositories === "number" && <>The code graph has {result.repositories} {result.repositories === 1 ? "repository" : "repositories"}{result.sample?.length ? `: ${result.sample.join(", ")}` : ""}.</>}
                </>
              ) : (
                <>
                  <b>Could not connect.</b> <ErrorText error={result.error} />
                </>
              )}
            </div>
          </div>
        )}
      </div>
      <ConfirmDelete
        open={unpairing}
        onClose={() => { unpair.reset(); setUnpairing(false); }}
        title="Unpair the code graph?"
        name={project.name}
        typeToConfirm={false}
        confirmLabel="Unpair"
        busy={unpair.isPending}
        {...(unpair.isError ? { error: (unpair.error as Error).message } : {})}
        onConfirm={() => unpair.mutate()}
      >
        <p>Answers stop linking to code, and the stored code graph key is deleted. Nothing changes on the code graph server. You can pair again at any time.</p>
      </ConfirmDelete>
    </>
  );
}

function PairForm({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [remote, setRemote] = useState("");
  const urlOk = /^https?:\/\/\S+$/i.test(url.trim());
  const m = useMutation({
    mutationFn: () =>
      unwrap<Project>(
        api.PUT("/api/v1/admin/projects/{id}/code-graph", {
          params: { path: { id: projectId } },
          body: { url: url.trim(), apiKey: apiKey.trim(), ...(remote.trim() ? { remoteProjectId: remote.trim() } : {}) },
        }),
      ),
    onSuccess: () => {
      setApiKey("");
      qc.invalidateQueries({ queryKey: ["project", projectId] });
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["whoami"] });
      toast("Paired with the code graph");
    },
  });
  return (
    <div className="tile">
      <div className="listHead">
        <h2><Network className="i" /> Pair with a code graph</h2>
        <Pill plain>Not paired</Pill>
      </div>
      <form
        className="formGrid"
        onSubmit={(e) => {
          e.preventDefault();
          if (urlOk && apiKey.trim()) m.mutate();
        }}
      >
        <div className="field">
          <label htmlFor="cgUrl">MCP address</label>
          <input id="cgUrl" className="input mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:8080/mcp" inputMode="url" autoComplete="off" />
          <span className="help">The code graph server's MCP address, as its own setup page shows it.</span>
        </div>
        <div className="field">
          <label htmlFor="cgKey">API key</label>
          <input id="cgKey" className="input mono" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password" />
          <span className="help">A read key from the code graph project. It is stored encrypted on this server and never shown again.</span>
        </div>
        <div className="field">
          <label htmlFor="cgRemote">Code graph project id <span className="optional">optional</span></label>
          <input id="cgRemote" className="input mono" value={remote} onChange={(e) => setRemote(e.target.value)} autoComplete="off" />
          <span className="help">Leave empty to use the project the key belongs to.</span>
        </div>
        {m.isError && <p className="formErr" role="alert"><ErrorText error={m.error} /></p>}
        <div className="row">
          <button type="submit" className="btn primary" disabled={!urlOk || !apiKey.trim() || m.isPending} aria-busy={m.isPending}>
            {m.isPending && <span className="spin" />} Pair
          </button>
        </div>
      </form>
    </div>
  );
}
