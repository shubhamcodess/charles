import { ErrorText } from "../ui/ErrorText";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ArrowRight, ChevronRight, DatabaseZap, Film, History, RefreshCw, RotateCcw } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, projectHeader, unwrap } from "../api/client";
import { useCan, useJobList, useSourceHistory, useSourceStatus, useSources } from "../api/queries";
import { absolute, fmt, timeAgo } from "../lib/format";
import { artifactKindLabel, bars, canRetry, jobDuration, jobTime, modalityLabel } from "../lib/jobs";
import { KINDS, partialText, routeLabel, scheduleLabel } from "../lib/sources";
import { Empty, ErrorState, jobStateLabel, jobTone, ListSkeleton, PageHead, Pill, Skeleton } from "../ui/States";
import { useToast } from "../ui/Toast";
import { JobDetail, useJobActions } from "./Jobs";
import { SOURCE_ICONS } from "./Sources";
import { useIds, useResolved } from "../shell/useScope";
import { NotFound } from "./NotFound";
import { urlId, shortId } from "../lib/ids";

function Stat({ k, n, d, to, loading }: { k: string; n?: string; d?: ReactNode; to?: () => void; loading?: boolean }) {
  const body = (
    <>
      <div className="k">{k}{to && <ArrowRight className="i go" aria-hidden />}</div>
      <div className="n">{loading ? <Skeleton w={72} h={30} /> : n}</div>
      <div className="d">{loading ? <Skeleton w="60%" h={10} /> : d}</div>
    </>
  );
  return to ? <button className="card stat statBtn" onClick={to}>{body}</button> : <div className="card stat">{body}</div>;
}

/** One source: what it holds by kind and modality, its sync history and its media work, each count opening its list. */
export function SourceDetailPage() {
  const { orgId, projectId, sourceId } = useIds();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const st = useSourceStatus(projectId, sourceId);
  const history = useSourceHistory(projectId, sourceId, 8);
  const media = useJobList(projectId, { source: sourceId ?? "", kind: "media", limit: 8, offset: 0 });
  const sources = useSources(projectId);
  const can = useCan(projectId);
  const actions = useJobActions(projectId);
  const qc = useQueryClient();
  const lastSeen = useRef<{ source: string; at?: string } | null>(null);
  useEffect(() => {
    const source = st.data?.source;
    if (!source) return;
    if (source.lastSyncAt && lastSeen.current?.source === source.id && lastSeen.current.at !== source.lastSyncAt) {
      for (const key of ["ask", "search", "reader", "sources", "artifacts"]) qc.invalidateQueries({ queryKey: [key, projectId] });
    }
    lastSeen.current = { source: source.id, at: source.lastSyncAt };
  }, [st.data?.source, projectId, qc]);
  const toast = useToast();
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const sourceName = (id: string) => sources.data?.find((s) => s.id === id)?.name;
  const go = (page: string, q: Record<string, string> = {}) => navigate(`${base}/${page}?${new URLSearchParams(q)}`);
  const openJob = useResolved("job", projectId, params.get("job"));
  const showJob = (id?: string) => setParams(id ? { job: id } : {});

  const sync = useMutation({
    mutationFn: () =>
      unwrap<{ queued: boolean; reason?: string }>(api.POST("/api/v1/sources/{id}/sync", { params: { ...projectHeader(projectId!), path: { id: sourceId! }, query: { full: "false" } } } as never)),
    onSuccess: (r) => {
      for (const key of ["source-status", "jobs", "status"]) qc.invalidateQueries({ queryKey: [key, projectId] });
      toast(r.queued ? `Sync of ${st.data?.source.name} queued` : `${st.data?.source.name}: ${r.reason ?? "not queued"}`);
    },
    onError: (e) => toast((e as Error).message, "bad"),
  });

  // A source this key can't see reads the same as one that doesn't exist.
  if (sources.data && (!sourceId || !sources.data.some((x) => x.id === sourceId))) return <NotFound />;
  if (st.isError) {
    return (
      <div className="page">
        <button className="btn quiet sm backBtn" onClick={() => navigate(`${base}/sources`)}><ArrowLeft className="i" /> Sources</button>
        <div className="card"><ErrorState error={st.error} what="This source" onRetry={() => st.refetch()} /></div>
      </div>
    );
  }
  const d = st.data;
  const s = d?.source;
  const configured = sources.data?.find(source => source.id === s?.id);
  const pilotPage = configured?.kind === "confluence" && configured.root.scopeMode === "single" ? configured.root.pageId : undefined;
  const Icon = s ? SOURCE_ICONS[s.kind] ?? DatabaseZap : DatabaseZap;
  const kinds = bars(d?.kinds);
  const modalities = bars(d?.modalities);
  const mediaDone = d?.media.done ?? 0;
  const mediaOpen = (d?.media.queued ?? 0) + (d?.media.running ?? 0);
  const mediaFailed = d?.media.failed ?? 0;
  const syncing = d?.syncing;
  const run = s?.lastRun;
  const scope = s?.scopeMode === "single" ? "Single page" : s?.scopeMode === "space" ? "Full space" : s?.scopeMode === "tree" ? "Page tree" : undefined;
  const gaps = run?.partialFields.filter(field => !s?.partialFields.includes(field)) ?? [];

  return (
    <div className="page">
      <button className="btn quiet sm backBtn" onClick={() => navigate(`${base}/sources`)}><ArrowLeft className="i" /> Sources</button>
      <PageHead
        title={s?.name ?? "Source"}
        desc={s ? <span className="srcSub"><span className="srcKind" aria-hidden><Icon /></span>{KINDS.find((k) => k.kind === s.kind)?.label ?? s.kind} · {routeLabel(s.kind, s.route)} · {scheduleLabel(s.schedule)} · added {timeAgo(s.createdAt)}</span> : undefined}
        actions={
          <div className="row tight" style={{ flexWrap: "wrap" }}>
          {s && <button className="btn secondary" onClick={() => go("ask", { source: s.id, ...(pilotPage ? { page: pilotPage } : {}) })}>Ask this source <ArrowRight className="i" /></button>}
          {s && can.write && s.kind !== "channel" && (
            <button className="btn primary" disabled={!!syncing || sync.isPending} aria-busy={!!syncing || sync.isPending} onClick={() => sync.mutate()}>
              {syncing || sync.isPending ? <span className="spin" /> : <RefreshCw className="i" />} {syncing ? (syncing.state === "running" ? "Syncing" : "Sync queued") : "Sync now"}
            </button>
          )}
          </div>
        }
      />

      {syncing && (
        <button className="card liveCard" onClick={() => showJob(syncing.id)}>
          <span className="spin" />
          <span>
            <b>{syncing.state === "running" ? "Syncing now" : "Sync queued"}</b>
            <small>{syncing.startedAt ? `started ${timeAgo(syncing.startedAt)}${jobDuration(syncing) ? `, running for ${jobDuration(syncing)}` : ""}` : `queued ${timeAgo(syncing.createdAt)}`}{syncing.attempts > 1 ? ` · attempt ${syncing.attempts}` : ""}</small>
          </span>
          <ChevronRight className="i" />
        </button>
      )}
      {s?.lastError && !syncing && (
        <div className="card errCard"><AlertTriangle className="i" /><span><b>The last sync failed</b><small><ErrorText error={s.lastError} /></small></span></div>
      )}
      {s && s.partialFields.length > 0 && (
        <p className="partialLine standalone"><AlertTriangle className="i" /> This route does not read {partialText(s.partialFields)}, so what it brings in counts for a little less in answers.</p>
      )}

      <div className="statGrid">
        <Stat k="Items" loading={st.isLoading} n={d?.counts ? fmt(d.counts.artifacts) : "–"} d={d?.counts ? "pages, issues, files and more" : "counts are hidden for this key"} to={d?.counts?.artifacts ? () => go("artifacts", { source: sourceId! }) : undefined} />
        <Stat k="Passages" loading={st.isLoading} n={d?.counts ? fmt(d.counts.segments) : "–"} d="what search ranks and cites" />
        <Stat
          k="Media files"
          loading={st.isLoading}
          n={fmt(mediaDone)}
          d={mediaFailed ? <Pill tone="bad">{fmt(mediaFailed)} failed</Pill> : mediaOpen ? <Pill tone="info">{fmt(mediaOpen)} waiting</Pill> : "pictures and recordings read"}
          to={mediaFailed + mediaOpen + mediaDone ? () => go("jobs", { source: sourceId!, kind: "media", ...(mediaFailed ? { state: "failed" } : {}) }) : undefined}
        />
        <Stat k="Last sync" loading={st.isLoading} n={s?.lastSyncAt ? timeAgo(s.lastSyncAt) : "never"} d={s?.lastSyncAt ? absolute(s.lastSyncAt) : "sync it to read it"} to={d && d.syncs.done + d.syncs.failed ? () => go("jobs", { source: sourceId!, kind: "sync-source" }) : undefined} />
      </div>

      {s?.hasCheckpoint && <p className="partialLine standalone"><History className="i" /> Backfill incomplete · checkpoint saved</p>}
      {run && (
        <section className="tile" aria-labelledby="run-heading">
          <div className="listHead"><h2 id="run-heading">Last successful sync</h2><span className="note">{scope && `Scope: ${scope} · `}{absolute(run.completedAt)}</span></div>
          <div className="statGrid">
            <Stat k="Documents read" n={fmt(run.documents)} d="in this run" />
            <Stat k="Unchanged" n={fmt(run.unchanged)} d="documents reused" />
            <Stat k="Upstream requests" n={fmt(run.requests)} d="including retries" />
            <Stat k="Last inventory" n={s.lastInventoryAt ? timeAgo(s.lastInventoryAt) : "–"} d={s.lastInventoryAt ? absolute(s.lastInventoryAt) : "not recorded"} />
          </div>
          {gaps.length > 0 && <p className="partialLine standalone"><AlertTriangle className="i" /> Incomplete in this run: {partialText(gaps)}</p>}
        </section>
      )}
      {d?.counts && (
        <div className="cols2">
          <section className="tile" aria-labelledby="k-h">
            <div className="listHead"><h2 id="k-h">Items by kind</h2><span className="note">opens the list</span></div>
            <div className="screen">
              {kinds.length === 0 ? (
                <Empty icon={<DatabaseZap className="i" />} title="Nothing read yet">Sync the source and what it reads shows here.</Empty>
              ) : (
                <div className="kindBars">
                  {kinds.map((k) => (
                    <button key={k.key} className="kindBar barBtn" onClick={() => go("artifacts", { source: sourceId!, kind: k.key })} aria-label={`${fmt(k.n)} ${artifactKindLabel(k.key, k.n !== 1)}, open the list`}>
                      <span>{artifactKindLabel(k.key, true)}</span>
                      <span className="bar" aria-hidden><i style={{ width: `${k.share * 100}%` }} /></span>
                      <span className="n">{fmt(k.n)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </section>
          <section className="tile" aria-labelledby="m-h">
            <div className="listHead"><h2 id="m-h">Passages by modality</h2></div>
            <div className="screen">
              {modalities.length === 0 ? (
                <Empty icon={<DatabaseZap className="i" />} title="No passages yet">Each item is cut into passages that search ranks.</Empty>
              ) : (
                <div className="kindBars">
                  {modalities.map((m) => (
                    <div key={m.key} className="kindBar">
                      <span>{modalityLabel(m.key)}</span>
                      <span className="bar" role="img" aria-label={`${m.n} ${modalityLabel(m.key)}`}><i style={{ width: `${m.share * 100}%` }} /></span>
                      <span className="n">{fmt(m.n)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      <div className="cols2">
        <section className="tile" aria-labelledby="h-h">
          <div className="listHead">
            <h2 id="h-h">Sync history</h2>
            {(history.data?.syncs.total ?? 0) > 0 && <button className="btn quiet sm" onClick={() => go("jobs", { source: sourceId!, kind: "sync-source" })}>All syncs <ArrowRight className="i" /></button>}
          </div>
          <div className="screen">
            {history.isLoading ? (
              <ListSkeleton rows={3} />
            ) : history.isError ? (
              <ErrorState error={history.error} what="Sync history" onRetry={() => history.refetch()} />
            ) : (history.data?.syncs.items ?? []).length === 0 ? (
              <Empty icon={<History className="i" />} title="Never synced">Each sync is listed here with how long it took and what went wrong.</Empty>
            ) : (
              <ul className="list links">
                {history.data!.syncs.items.map((j) => (
                  <li key={j.id}>
                    <Link className="lrow" to={{ search: `?job=${urlId(j.id)}` }}>
                      <div className="t">
                        {j.payload["full"] ? "Full resync" : "Sync"}
                        {j.error ? <span className="errLine"><ErrorText error={j.error} /></span> : <small>{jobDuration(j) ? `${j.finishedAt ? "took" : "running for"} ${jobDuration(j)}` : "waiting to start"}{j.attempts > 1 ? ` · attempt ${j.attempts}` : ""}</small>}
                      </div>
                      <Pill tone={jobTone(j.state)}>{jobStateLabel(j.state)}</Pill>
                      <span className="when" title={absolute(jobTime(j))}>{timeAgo(jobTime(j))}</span>
                      <ChevronRight className="i go" aria-hidden />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
        <section className="tile" aria-labelledby="md-h">
          <div className="listHead">
            <h2 id="md-h">Media work</h2>
            {(media.data?.total ?? 0) > 0 && <button className="btn quiet sm" onClick={() => go("jobs", { source: sourceId!, kind: "media" })}>All media jobs <ArrowRight className="i" /></button>}
          </div>
          <div className="screen">
            {media.isLoading ? (
              <ListSkeleton rows={3} />
            ) : media.isError ? (
              <ErrorState error={media.error} what="Media work" onRetry={() => media.refetch()} />
            ) : (media.data?.items ?? []).length === 0 ? (
              <Empty icon={<Film className="i" />} title="No media work">Pictures, slides and recordings from this source are read one at a time, after the sync.</Empty>
            ) : (
              <ul className="list links">
                {media.data!.items.map((j) => {
                  const retry = can.write && canRetry(j);
                  return (
                    <li key={j.id} className={retry ? "withAct" : undefined}>
                      <Link className="lrow" to={{ search: `?job=${urlId(j.id)}` }}>
                        <div className="t">
                          {j.payload.doc?.title ?? shortId(j.id)}
                          {j.error ? <span className="errLine"><ErrorText error={j.error} /></span> : <small>{j.state === "queued" ? "waits for its turn" : jobDuration(j) ? `${j.finishedAt ? "took" : "running for"} ${jobDuration(j)}` : ""}</small>}
                        </div>
                        <Pill tone={jobTone(j.state)}>{jobStateLabel(j.state)}</Pill>
                        {!retry && <span className="when" title={absolute(jobTime(j))}>{timeAgo(jobTime(j))}</span>}
                        {!retry && <ChevronRight className="i go" aria-hidden />}
                      </Link>
                      {retry && <button className="btn quiet sm" disabled={actions.busy(j.id)} onClick={() => actions.retry.mutate(j.id)}><RotateCcw className="i" /> Retry</button>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      </div>
      {projectId && <JobDetail projectId={projectId} jobId={openJob} onClose={() => showJob(undefined)} sourceName={sourceName} base={base} />}
    </div>
  );
}
