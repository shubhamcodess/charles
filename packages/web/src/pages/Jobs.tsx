import { ErrorList, ErrorText } from "../ui/ErrorText";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Activity, ArrowRight, ChevronLeft, ChevronRight, Cpu, RotateCcw, XCircle } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, projectHeader, unwrap, type Job } from "../api/client";
import { useCan, useJob, useJobList, useSources } from "../api/queries";
import { absolute, fmt, jobKindLabel, timeAgo } from "../lib/format";
import {
  canCancel, canRetry, HEAVY_JOB_KINDS, JOB_KINDS, JOB_STATES, jobDuration, jobFilterFrom, jobFilterParams, jobQuery, jobSubject,
  jobTime, PAGE_SIZE, priorityLabel, rangeText, waitingText, type JobFilter,
} from "../lib/jobs";
import { Dialog } from "../ui/Dialog";
import { Empty, ErrorState, jobStateLabel, jobTone, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { Select } from "../ui/Select";
import { useIds, useResolved } from "../shell/useScope";
import { urlId, shortId } from "../lib/ids";

/** Cancel and retry, with the lists that show jobs read again after. */
export function useJobActions(projectId?: string) {
  const qc = useQueryClient();
  const toast = useToast();
  const after = (verb: string) => (j: Job) => {
    for (const key of ["jobs", "status", "source-status", "sources", "overview"]) qc.invalidateQueries({ queryKey: [key, projectId] });
    toast(`${jobKindLabel(j.kind)} job ${verb}`);
  };
  const cancel = useMutation({
    mutationFn: (id: string) => unwrap<Job>(api.POST("/api/v1/jobs/{id}/cancel", { params: { ...projectHeader(projectId!), path: { id } } } as never)),
    onSuccess: after("cancelled"),
    onError: (e) => toast((e as Error).message, "bad"),
  });
  const retry = useMutation({
    mutationFn: (id: string) => unwrap<Job>(api.POST("/api/v1/jobs/{id}/retry", { params: { ...projectHeader(projectId!), path: { id } } } as never)),
    onSuccess: after("queued again"),
    onError: (e) => toast((e as Error).message, "bad"),
  });
  return { cancel, retry, busy: (id: string) => (cancel.isPending && cancel.variables === id) || (retry.isPending && retry.variables === id) };
}

/** Every job in the project with its live state; filter by state, kind and source; cancel and retry. */
export function JobsPage() {
  const { orgId, projectId } = useIds();
  const [params, setParams] = useSearchParams();
  const asked = jobFilterFrom(params);
  // The address carries short ids: the source filter and the open job are matched back to full ones first.
  const sourceKey = useResolved("source", projectId, asked.source);
  const filter = { ...asked, ...(asked.source ? { source: sourceKey } : {}) };
  const list = useJobList(!asked.source || sourceKey ? projectId : undefined, jobQuery(filter));
  const sources = useSources(projectId);
  const can = useCan(projectId);
  const actions = useJobActions(projectId);
  const sourceName = (id: string) => sources.data?.find((s) => s.id === id)?.name;
  const set = (patch: Partial<JobFilter>) => setParams(jobFilterParams({ ...filter, offset: 0, ...patch }));
  const openJob = useResolved("job", projectId, params.get("job"));
  const showJob = (id?: string) => {
    const next = new URLSearchParams(params);
    if (id) next.set("job", id);
    else next.delete("job");
    setParams(next);
  };
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";

  const counts = list.data?.counts;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : undefined;
  const items = list.data?.items ?? [];
  const active = (counts?.queued ?? 0) + (counts?.running ?? 0);

  return (
    <div className="page">
      <PageHead
        title="Jobs"
        desc="The work behind every source: syncs, embedding, pictures and recordings, verification. Work you start runs before scheduled work, and one heavy job (media, re-embedding, verification) runs at a time."
      />
      <div className="tile">
        <div className="jobBar">
          <div className="seg" role="group" aria-label="State">
            <button aria-pressed={!filter.state} onClick={() => set({ state: undefined })}>All{total !== undefined && <span className="cnt">{fmt(total)}</span>}</button>
            {JOB_STATES.map((st) => (
              <button key={st} aria-pressed={filter.state === st} onClick={() => set({ state: st })}>
                {jobStateLabel(st)}{counts && <span className={`cnt${st === "failed" && counts[st] ? " bad" : ""}`}>{fmt(counts[st] ?? 0)}</span>}
              </button>
            ))}
          </div>
          <div className="row tight jobFilters">
            <Select className="sm" label="Kind" value={filter.kind ?? ""} onChange={(v) => set({ kind: v || undefined })}
              options={[{ value: "", label: "Every kind" }, ...JOB_KINDS.map((k) => ({ value: k, label: jobKindLabel(k) }))]} />
            <Select className="sm" label="Source" value={filter.source ?? ""} onChange={(v) => set({ source: v || undefined })}
              search={(sources.data?.length ?? 0) > 8} searchPlaceholder="Find a source"
              options={[
                { value: "", label: "Every source" },
                ...(sources.data ?? []).map((s) => ({ value: s.id, label: s.name })),
                ...(filter.source && !sourceName(filter.source) ? [{ value: filter.source, label: filter.source }] : []),
              ]} />
          </div>
        </div>
        {active > 0 && (
          <p className="liveNote"><span className="spin" /> {active === 1 ? "1 job is" : `${fmt(active)} jobs are`} queued or running; this list follows them.</p>
        )}
        <div className="screen">
          {list.isLoading ? (
            <ListSkeleton rows={5} />
          ) : list.isError ? (
            <ErrorState error={list.error} what="Jobs" onRetry={() => list.refetch()} />
          ) : items.length === 0 ? (
            <Empty icon={<Activity className="i" />} title={filter.state || filter.kind || filter.source ? "No jobs match" : "No jobs yet"}>
              {filter.state || filter.kind || filter.source ? "Try another state, kind or source." : "A job starts when a source syncs."}
            </Empty>
          ) : (
            <table className="tbl jobTbl">
              <thead>
                <tr><th>Job</th><th>State</th><th className="hideSm">Attempts</th><th className="hideSm">When</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {items.map((j) => {
                  const subject = jobSubject(j, sourceName);
                  const wait = waitingText(j);
                  return (
                    <tr key={j.id} className="clickRow" onClick={() => showJob(j.id)}>
                      <td>
                        <button type="button" className="titleBtn" onClick={(e) => { e.stopPropagation(); showJob(j.id); }}>{jobKindLabel(j.kind)}{HEAVY_JOB_KINDS.has(j.kind) && <Cpu className="i heavyMark" aria-label="heavy" />}</button>
                        <small>{subject ?? shortId(j.id)}</small>
                        {j.error && <span className="errLine"><ErrorText error={j.error} /></span>}
                      </td>
                      <td>
                        <Pill tone={jobTone(j.state)}>{jobStateLabel(j.state)}</Pill>
                        {wait && <small className="waitNote">{wait}</small>}
                      </td>
                      <td className="hideSm num">{j.attempts}</td>
                      <td className="hideSm" title={absolute(jobTime(j))}>
                        {timeAgo(jobTime(j))}
                        {jobDuration(j) && <small>{j.finishedAt ? "took" : "running for"} {jobDuration(j)}</small>}
                      </td>
                      <td className="act" onClick={(e) => e.stopPropagation()}>
                        {can.write && canCancel(j) && <button className="btn quiet sm" disabled={actions.busy(j.id)} onClick={() => actions.cancel.mutate(j.id)}><XCircle className="i" /> <span className="lbl">Cancel</span></button>}
                        {can.write && canRetry(j) && <button className="btn quiet sm" disabled={actions.busy(j.id)} onClick={() => actions.retry.mutate(j.id)}><RotateCcw className="i" /> <span className="lbl">Retry</span></button>}
                        <button className="btn quiet sm icon" aria-label={`Details of ${jobKindLabel(j.kind)} job`} onClick={() => showJob(j.id)}><ChevronRight className="i" /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        {list.data && list.data.total > 0 && (
          <div className="pager">
            <span className="note">{rangeText(filter.offset, items.length, list.data.total)}</span>
            <div className="row tight">
              <button className="btn secondary sm" disabled={filter.offset === 0} onClick={() => set({ offset: Math.max(0, filter.offset - PAGE_SIZE) })}><ChevronLeft className="i" /> Newer</button>
              <button className="btn secondary sm" disabled={filter.offset + PAGE_SIZE >= list.data.total} onClick={() => set({ offset: filter.offset + PAGE_SIZE })}>Older <ChevronRight className="i" /></button>
            </div>
          </div>
        )}
      </div>
      {!can.write && <p className="note" style={{ marginTop: 12 }}>Cancelling and retrying jobs needs a key with the write scope.</p>}
      {projectId && <JobDetail projectId={projectId} jobId={openJob} onClose={() => showJob(undefined)} sourceName={sourceName} base={base} />}
    </div>
  );
}

/** One job in full: state, timing, attempts, lease or backoff, its error, and cancel or retry. */
export function JobDetail({ projectId, jobId, onClose, sourceName, base }: {
  projectId: string;
  jobId?: string;
  onClose: () => void;
  sourceName: (id: string) => string | undefined;
  base: string;
}) {
  const job = useJob(projectId, jobId);
  const can = useCan(projectId);
  const actions = useJobActions(projectId);
  const navigate = useNavigate();
  const j = job.data;
  const sourceId = j?.payload.sourceId;
  const rows: Array<[string, string | undefined, string?]> = j
    ? [
        ["Kind", `${jobKindLabel(j.kind)}${HEAVY_JOB_KINDS.has(j.kind) ? " (heavy: one at a time)" : ""}`],
        ["Priority", priorityLabel(j.priority)],
        ["Queued", timeAgo(j.createdAt), absolute(j.createdAt)],
        ["Started", j.startedAt ? timeAgo(j.startedAt) : "not yet", absolute(j.startedAt)],
        ["Finished", j.finishedAt ? timeAgo(j.finishedAt) : j.state === "running" ? "still running" : "not yet", absolute(j.finishedAt)],
        ["Ran for", jobDuration(j)],
        ["Attempts", String(j.attempts)],
        ["Waits until", j.notBefore && Date.parse(j.notBefore) > Date.now() ? absolute(j.notBefore) : undefined],
        ["Lease runs out", j.leaseUntil ? absolute(j.leaseUntil) : undefined],
        ["Last sign of life", j.heartbeatAt ? timeAgo(j.heartbeatAt) : undefined, absolute(j.heartbeatAt)],
        ["File", j.payload.doc?.title],
        ["Job id", shortId(j.id), j.id],
      ]
    : [];
  return (
    <Dialog
      open={!!jobId}
      onClose={onClose}
      title={j ? `${jobKindLabel(j.kind)} job` : "Job"}
      actions={
        j && (
          <>
            {sourceId && sourceName(sourceId) && (
              <button className="btn secondary grow" onClick={() => { onClose(); navigate(`${base}/sources/${urlId(sourceId)}`); }}>
                {sourceName(sourceId)} <ArrowRight className="i" />
              </button>
            )}
            {can.write && canCancel(j) && <button className="btn secondary" disabled={actions.busy(j.id)} onClick={() => actions.cancel.mutate(j.id)}><XCircle className="i" /> Cancel job</button>}
            {can.write && canRetry(j) && <button className="btn primary" disabled={actions.busy(j.id)} onClick={() => actions.retry.mutate(j.id)}><RotateCcw className="i" /> Retry</button>}
            {!(can.write && (canCancel(j) || canRetry(j))) && <button className="btn primary" onClick={onClose}>Done</button>}
          </>
        )
      }
    >
      {job.isLoading ? (
        <ListSkeleton rows={4} />
      ) : job.isError ? (
        <ErrorState error={job.error} what="This job" onRetry={() => job.refetch()} />
      ) : j ? (
        <>
          <div className="jobHead">
            <Pill tone={jobTone(j.state)}>{jobStateLabel(j.state)}</Pill>
            {sourceId && <span className="note">{sourceName(sourceId) ?? shortId(sourceId)}</span>}
            {j.state === "running" && <span className="spin" aria-label="running" />}
          </div>
          {waitingText(j) && <p className="note">This job {waitingText(j)}.</p>}
          <dl className="facts">
            {rows.filter(([, v]) => v).map(([k, v, title]) => (
              <div key={k}><dt>{k}</dt><dd title={title || undefined} className={k === "Job id" ? "mono" : undefined}>{v}</dd></div>
            ))}
          </dl>
          {j.error ? (
            <div className="errBox">
              <span className="errBoxLabel">{j.state === "failed" ? "Why it failed" : "Last error"}</span>
              <ErrorList error={j.error} />
            </div>
          ) : typeof j.payload["lastError"] === "string" ? (
            <div className="errBox quiet">
              <span className="errBoxLabel">Why it failed before it was retried</span>
              <ErrorList error={j.payload["lastError"] as string} />
            </div>
          ) : null}
          {j.state === "failed" && j.kind === "media" && <p className="note">Retrying reads the file again from the start; a file that fails the same way may need a fix on the machine that reads media.</p>}
        </>
      ) : null}
    </Dialog>
  );
}
