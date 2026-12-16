import { Activity, ArrowRight, ChevronRight, DatabaseZap, FileText, FolderOpen, GitBranch, Github, MessagesSquare, Upload, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useJobs, useOverview } from "../api/queries";
import { absolute, fmt, jobKindLabel, sourceKindLabel, timeAgo } from "../lib/format";
import { artifactKindLabel } from "../lib/jobs";
import { projectPath, useScope } from "../shell/useScope";
import { Empty, ErrorState, jobStateLabel, jobTone, ListSkeleton, PageHead, PageLink, Pill, Skeleton } from "../ui/States";
import { urlId, shortId } from "../lib/ids";

const SOURCE_ICONS: Record<string, LucideIcon> = {
  git: GitBranch, github: Github, confluence: FileText, jira: FileText, folder: FolderOpen, upload: Upload, channel: MessagesSquare,
};

const ROUTES: Record<string, string> = { "rest-token": "REST token", "mcp-oauth": "MCP sign-in", "export-upload": "Export upload", local: "Local" };

function Stat({ k, n, d, loading, to }: { k: string; n?: string; d?: ReactNode; loading?: boolean; to?: () => void }) {
  const body = (
    <>
      <div className="k">{k}{to && <ArrowRight className="i go" aria-hidden />}</div>
      <div className="n">{loading ? <Skeleton w={72} h={30} /> : n}</div>
      <div className="d">{loading ? <Skeleton w="60%" h={10} /> : d}</div>
    </>
  );
  return to ? <button className="card stat statBtn" onClick={to}>{body}</button> : <div className="card stat">{body}</div>;
}

export function Overview() {
  const { orgId, projectId } = useScope();
  const ov = useOverview(projectId);
  const jobs = useJobs(projectId, 8);
  const base = (page: string) => (orgId && projectId ? projectPath(orgId, projectId, page) : "/");
  const navigate = useNavigate();

  const kinds = Object.entries(ov.data?.artifactsByKind ?? {}).sort((a, b) => b[1].count - a[1].count);
  const artifacts = kinds.reduce((a, [, v]) => a + v.count, 0);
  const sources = ov.data?.sources ?? [];
  const failing = sources.filter((s) => s.lastError).length;
  const maxKind = Math.max(1, ...kinds.map(([, v]) => v.count));

  return (
    <div className="page">
      <PageHead
        title={ov.data?.project.name ?? "Overview"}
        desc={ov.data?.project.description ?? "Sources, what was ingested from them and the jobs that read them."}
        actions={<PageLink to={base("ask")} variant="secondary">Ask the project</PageLink>}
      />

      {ov.isError ? (
        <div className="card"><ErrorState error={ov.error} what="Project overview" onRetry={() => ov.refetch()} /></div>
      ) : (
        <div className="statGrid">
          <Stat k="Sources" to={() => navigate(base("sources"))} loading={ov.isLoading} n={fmt(sources.length)} d={failing ? <Pill tone="bad">{failing} with an error</Pill> : `${ov.data?.repositories.length ?? 0} repositories`} />
          <Stat k="Items" to={artifacts ? () => navigate(base("artifacts")) : undefined} loading={ov.isLoading} n={fmt(artifacts)} d={ov.data?.segments !== undefined ? `${fmt(ov.data.segments)} passages` : "pages, issues, PRs, recordings…"} />
          <Stat k="Decisions" loading={ov.isLoading} n={fmt(ov.data?.decisions.current ?? 0)} d="accepted and current" />
          <Stat k="Open questions" loading={ov.isLoading} n={fmt(ov.data?.openQuestions.count ?? 0)} d="waiting for a person to answer" />
        </div>
      )}

      <div className="cols2">
        <section className="tile" aria-labelledby="src-h">
          <div className="listHead">
            <h2 id="src-h">Sources</h2>
            <PageLink to={base("sources")}>Manage</PageLink>
          </div>
          <div className="screen">
            {ov.isLoading ? (
              <ListSkeleton rows={4} />
            ) : ov.isError ? (
              <ErrorState error={ov.error} what="Sources" onRetry={() => ov.refetch()} />
            ) : sources.length === 0 ? (
              <Empty icon={<DatabaseZap className="i" />} title="No sources yet">
                Add a repository, a Confluence space, a Jira project or a folder, and it is read into the project. Add one from Sources.
              </Empty>
            ) : (
              <ul className="list links">
                {sources.map((s) => {
                  const Icon = SOURCE_ICONS[s.kind] ?? DatabaseZap;
                  return (
                    <li key={s.id}>
                      <Link className="lrow withIcon" to={`${base("sources")}/${urlId(s.id)}`}>
                        <span className="srcKind" aria-hidden><Icon /></span>
                        <div className="t">
                          {s.name}
                          {s.lastError ? <span className="errLine" title={s.lastError}>{s.lastError}</span> : <small>{sourceKindLabel(s.kind)} · {ROUTES[s.route] ?? s.route}</small>}
                        </div>
                        {s.lastError ? <Pill tone="bad">Failed</Pill> : s.lastSyncAt ? <Pill tone="ok">Synced</Pill> : <Pill>Not synced</Pill>}
                        <span className="when" title={absolute(s.lastSyncAt)}>{timeAgo(s.lastSyncAt)}</span>
                        <ChevronRight className="i go" aria-hidden />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>

        <section className="tile" aria-labelledby="jobs-h">
          <div className="listHead">
            <h2 id="jobs-h">Recent jobs</h2>
            <PageLink to={base("jobs")}>All jobs</PageLink>
          </div>
          <div className="screen">
            {jobs.isLoading ? (
              <ListSkeleton rows={4} />
            ) : jobs.isError ? (
              <ErrorState error={jobs.error} what="Jobs" onRetry={() => jobs.refetch()} />
            ) : (jobs.data?.items ?? []).length === 0 ? (
              <Empty icon={<Activity className="i" />} title="No jobs yet">A job starts when a source syncs.</Empty>
            ) : (
              <>
                <ul className="list links">
                  {jobs.data!.items.map((j) => (
                    <li key={j.id}>
                      <Link className="lrow" to={`${base("jobs")}?job=${urlId(j.id)}`}>
                        <div className="t">
                          {jobKindLabel(j.kind)}{j.payload.doc?.title ? `: ${j.payload.doc.title}` : ""}
                          {j.error ? <span className="errLine" title={j.error}>{j.error}</span> : <small>{shortId(j.id)}{j.attempts > 1 ? ` · attempt ${j.attempts}` : ""}</small>}
                        </div>
                        <Pill tone={jobTone(j.state)}>{jobStateLabel(j.state)}</Pill>
                        <span className="when" title={absolute(j.finishedAt ?? j.startedAt ?? j.createdAt)}>{timeAgo(j.finishedAt ?? j.startedAt ?? j.createdAt)}</span>
                        <ChevronRight className="i go" aria-hidden />
                      </Link>
                    </li>
                  ))}
                </ul>
                {jobs.data!.total > jobs.data!.items.length && (
                  <p className="note" style={{ padding: "4px 16px 12px" }}>{fmt(jobs.data!.total - jobs.data!.items.length)} more in Jobs</p>
                )}
              </>
            )}
          </div>
        </section>
      </div>

      {kinds.length > 0 && (
        <section className="tile sec" aria-labelledby="kinds-h">
          <div className="listHead">
            <h2 id="kinds-h">What was ingested</h2>
            <span className="note">{fmt(artifacts)} items by kind</span>
          </div>
          <div className="screen">
            <div className="kindBars">
              {kinds.map(([k, v]) => (
                <button className="kindBar barBtn" key={k} onClick={() => navigate(`${base("artifacts")}?kind=${encodeURIComponent(k)}`)} aria-label={`${fmt(v.count)} ${artifactKindLabel(k, v.count !== 1)}, open the list`}>
                  <span>{artifactKindLabel(k, true)}</span>
                  <span className="bar" aria-hidden><i style={{ width: `${(v.count / maxKind) * 100}%` }} /></span>
                  <span className="n">{fmt(v.count)}</span>
                </button>
              ))}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
