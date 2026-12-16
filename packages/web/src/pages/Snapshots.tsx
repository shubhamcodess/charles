import { ErrorText } from "../ui/ErrorText";
import { useQueryClient } from "@tanstack/react-query";
import { Camera, CheckCircle2, Download, Upload, XCircle } from "lucide-react";
import { useRef, useState } from "react";
import { AUTH_EVENT, authHeader, getToken } from "../api/client";
import { useOrganizations, useServerInfo, useWhoami } from "../api/queries";
import { useSession } from "../api/session";
import { fmt } from "../lib/format";
import { errorText } from "../lib/http";
import { projectPath, useIds } from "../shell/useScope";
import { Empty, ListSkeleton, PageHead, PageLink } from "../ui/States";
import { NotFound } from "./NotFound";
import { Select } from "../ui/Select";
import { urlId } from "../lib/ids";

export interface ImportReport {
  project: string;
  records: number;
  embeddings: { imported: number; dropped: number; droppedModels: string[] };
  needEmbedding: number;
  blobs: number;
  reembedJobId?: string;
}

/** Download a project as a snapshot, or load one made on another machine. */
export function SnapshotsPage() {
  const { projectId } = useIds();
  const session = useSession();
  const server = useServerInfo();
  if (session.kind !== "operator") return <NotFound />;
  return (
    <div className="page">
      <PageHead
        title="Snapshots"
        desc="A snapshot is the whole project in one file: records, vectors and media, never credentials, keys or query logs. Use one to move a project to another machine or keep a copy."
      />
      {server.isLoading ? (
        <div className="tile"><ListSkeleton rows={2} /></div>
      ) : !server.data?.snapshots ? (
        <div className="card">
          <Empty icon={<Camera className="i" />} title="Snapshots are taken on the server">
            {server.data?.mode === "central"
              ? "On a shared server, snapshots are made and loaded by whoever runs it, with kg snapshot export and kg snapshot import."
              : "This server was started without a snapshot folder, so snapshots are made with kg snapshot export and kg snapshot import."}
          </Empty>
        </div>
      ) : (
        <div className="rows">
          {projectId && <DownloadSnapshot projectId={projectId} />}
          <ImportSnapshot />
        </div>
      )}
    </div>
  );
}

function DownloadSnapshot({ projectId }: { projectId: string }) {
  const who = useWhoami(projectId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const download = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const res = await fetch(`/api/v1/admin/projects/${urlId(projectId)}/snapshot`, { headers: authHeader(getToken()) });
      if (res.status === 401) window.dispatchEvent(new Event(AUTH_EVENT));
      if (!res.ok) throw new Error(errorText(res.status, await res.text()));
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `${projectId}.tar`;
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="tile">
      <div className="listHead"><h2>Download {who.data?.project.name ?? "this project"}</h2></div>
      <div className="pad">
        <div className="row">
          <button className="btn secondary" onClick={download} disabled={busy} aria-busy={busy}>
            {busy ? <span className="spin" /> : <Download className="i" />} Download snapshot
          </button>
          <span className="note">A .tar file. It holds everything in the project, so keep it as safe as the project itself.</span>
        </div>
        {error && <p className="formErr" role="alert"><ErrorText error={error} /></p>}
      </div>
    </section>
  );
}

function ImportSnapshot() {
  const qc = useQueryClient();
  const orgs = useOrganizations();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File>();
  const [org, setOrg] = useState("");
  const [replace, setReplace] = useState(false);
  const [progress, setProgress] = useState<number>();
  const [report, setReport] = useState<ImportReport>();
  const [error, setError] = useState<string>();
  const orgId = org || orgs.data?.[0]?.id || "";

  const upload = () => {
    if (!file) return;
    setError(undefined);
    setReport(undefined);
    setProgress(0);
    const q = new URLSearchParams({ ...(orgId ? { org: orgId } : {}), ...(replace ? { replace: "true" } : {}) });
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/v1/admin/snapshots?${q}`);
    for (const [k, v] of Object.entries(authHeader(getToken()))) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader("content-type", "application/x-tar");
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(e.loaded / e.total);
    xhr.onload = () => {
      setProgress(undefined);
      if (xhr.status === 401) window.dispatchEvent(new Event(AUTH_EVENT));
      if (xhr.status >= 200 && xhr.status < 300) {
        setReport(JSON.parse(xhr.responseText) as ImportReport);
        setFile(undefined);
        if (input.current) input.current.value = "";
        qc.invalidateQueries({ queryKey: ["projects"] });
      } else setError(errorText(xhr.status, xhr.responseText));
    };
    xhr.onerror = () => {
      setProgress(undefined);
      setError("The upload did not reach the server.");
    };
    xhr.send(file);
  };

  return (
    <section className="tile">
      <div className="listHead"><h2>Load a snapshot</h2></div>
      <div className="pad formGrid">
        <div className="field">
          <label htmlFor="snapFile">Snapshot file</label>
          <input id="snapFile" ref={input} className="input file" type="file" accept=".tar,application/x-tar" onChange={(e) => setFile(e.target.files?.[0] ?? undefined)} />
          <span className="help">A .tar from Download snapshot or kg snapshot export. Vectors from another embedding model are left out and embedded again here.</span>
        </div>
        <div className="field">
          <label htmlFor="snapOrg">Organization</label>
          <Select id="snapOrg" value={orgId} onChange={setOrg} search={(orgs.data?.length ?? 0) > 8} searchPlaceholder="Find an organization"
            options={(orgs.data ?? []).map((o) => ({ value: o.id, label: o.name }))} />
        </div>
        <label className="check">
          <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
          <span>
            <b>Replace a project with the same id</b>
            <small className={replace ? "warnText" : undefined}>
              {replace
                ? "The project here is deleted first, with its keys, credentials and code graph pairing: a snapshot holds none of those, so make new keys afterwards."
                : "Without this, loading a project that is already here is refused."}
            </small>
          </span>
        </label>
        {progress !== undefined && (
          <div className="row">
            <div className="progress grow" aria-label="Upload progress"><i style={{ width: `${Math.round(progress * 100)}%` }} /></div>
            <span className="note mono">{progress < 1 ? `${Math.round(progress * 100)}%` : "Loading…"}</span>
          </div>
        )}
        {error && (
          <div className="result bad" role="alert"><XCircle className="i" /><div><b>Not loaded.</b> <ErrorText error={error} /></div></div>
        )}
        {report && <ReportView report={report} orgId={orgId} />}
        <div className="row">
          <button className="btn primary" disabled={!file || progress !== undefined} onClick={upload} aria-busy={progress !== undefined}>
            {progress !== undefined ? <span className="spin" /> : <Upload className="i" />} Load snapshot
          </button>
        </div>
      </div>
    </section>
  );
}

function ReportView({ report, orgId }: { report: ImportReport; orgId: string }) {
  const e = report.embeddings;
  return (
    <div className="result ok" role="status">
      <CheckCircle2 className="i" />
      <div>
        <b>Loaded {report.project}.</b> {fmt(report.records)} records, {fmt(report.blobs)} media files, {fmt(e.imported)} vectors kept.
        {e.dropped > 0 && <> {fmt(e.dropped)} vectors from another model ({e.droppedModels.join(", ")}) were left out.</>}
        {report.needEmbedding > 0 && <> {fmt(report.needEmbedding)} segments are queued to be embedded with this server's model.</>}
        <div className="row" style={{ marginTop: 10 }}>
          <PageLink to={projectPath(orgId, report.project, "overview")} variant="secondary">Open the project</PageLink>
        </div>
      </div>
    </div>
  );
}
