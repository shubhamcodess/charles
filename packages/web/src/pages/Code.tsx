import { ChevronLeft, ChevronRight, Code2, FileText, GitCommitHorizontal, GitPullRequest, History, Scale, Search, Ticket } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useCan, useCodeSymbols, useCodeView, useHistory, type CodeTarget, type EvidenceItem } from "../api/queries";
import { CODE_KINDS, codeGraphNodeUrl, codeKindLabel, codeViewPath, codeWhere, qualifiedName, stableCodeAddress, type CodeMention } from "../lib/code";
import { artifactKindLabel } from "../lib/jobs";
import { CopyButton } from "../ui/Copy";
import { usePairing } from "../ui/CodeLink";
import { Empty, ErrorState, ExternalLink, ListSkeleton, PageHead, Pill } from "../ui/States";
import { EvidenceCard, Insufficient } from "./Ask";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/**
 * Everything known about a piece of code: find it by name, then see the passages, decisions, tickets
 * and changes linked to it, ranked and cited, with its node in the code graph one click away.
 * `?key=` (symbol key), `?nodeId=` or `?repo=&path=` pick the code.
 */
export function CodePage() {
  const { projectId } = useParams();
  const [params] = useSearchParams();
  const t: CodeTarget = {
    ...(params.get("key") ? { key: params.get("key")! } : {}),
    ...(params.get("nodeId") ? { nodeId: params.get("nodeId")! } : {}),
    ...(params.get("path") ? { path: params.get("path")!, ...(params.get("repo") ? { repo: params.get("repo")! } : {}) } : {}),
  };
  const picked = !!(t.key || t.nodeId || t.path);
  return (
    <div className="page">
      <PageHead
        title="Code view"
        desc="Everything the project knows about a piece of code: the pages, decisions, tickets, pull requests and commits linked to it, ranked and cited."
      />
      {picked ? <CodeDetail projectId={projectId!} t={t} /> : <FindCode projectId={projectId!} />}
    </div>
  );
}

// ---- Finding code ----

function FindCode({ projectId }: { projectId: string }) {
  const { orgId } = useParams();
  const [params, setParams] = useSearchParams();
  const f = { q: params.get("q") ?? "", repo: params.get("repo") ?? undefined, kind: params.get("kind") ?? undefined, offset: Number(params.get("offset")) || 0 };
  const [typed, setTyped] = useState(f.q);
  useEffect(() => setTyped(f.q), [f.q]);
  const set = (patch: Partial<typeof f>) => {
    const n = { ...f, offset: 0, ...patch };
    const p = new URLSearchParams();
    if (n.q) p.set("q", n.q);
    if (n.repo) p.set("repo", n.repo);
    if (n.kind) p.set("kind", n.kind);
    if (n.offset) p.set("offset", String(n.offset));
    setParams(p);
  };
  const list = useCodeSymbols(projectId, f);
  const base = `/o/${encodeURIComponent(orgId!)}/p/${encodeURIComponent(projectId)}`;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    set({ q: typed });
  };
  const items = list.data?.items ?? [];
  return (
    <>
      <form className="tile askForm" onSubmit={submit} role="search">
        <div className="askRow">
          <label className="searchBox askBox">
            <Search className="i" aria-hidden />
            <input className="input" placeholder="A class, method, endpoint or file, such as RefundService" aria-label="Code name" value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={300} />
          </label>
          <button className="btn primary" type="submit">Find</button>
        </div>
        <div className="row tight askFilters">
          <select className="input sm" aria-label="Repository" value={f.repo ?? ""} onChange={(e) => set({ q: typed, repo: e.target.value || undefined })}>
            <option value="">Every repository</option>
            {(list.data?.repos ?? []).map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <select className="input sm" aria-label="Kind" value={f.kind ?? ""} onChange={(e) => set({ q: typed, kind: e.target.value || undefined })}>
            <option value="">Every kind</option>
            {CODE_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
        </div>
      </form>
      {list.isLoading ? (
        <div className="tile"><ListSkeleton rows={6} /></div>
      ) : list.isError ? (
        <div className="tile"><ErrorState error={list.error} what="The code list" onRetry={() => list.refetch()} /></div>
      ) : !items.length ? (
        <div className="tile">
          <Empty icon={<Code2 className="i" />} title={f.q ? `No code named like ${f.q}` : "No code from the code graph yet"}>
            {f.q ? "Try part of the name, or every repository and kind." : "Code appears here once the project is paired with a code graph and its scan has been read."}
          </Empty>
        </div>
      ) : (
        <div className="tile">
          <div className="listHead">
            <h2>{f.q ? "Matching code" : "Code in the latest scan"}</h2>
            <span className="note">{list.data!.total.toLocaleString()} {list.data!.total === 1 ? "symbol" : "symbols"}</span>
          </div>
          <ul className="list codeList">
            {items.map((c) => (
              <li key={c.symbolKey}>
                <Link className="codeRow" to={codeViewPath(base, c.symbolKey)}>
                  <span className="chip">{codeKindLabel(c.kind)}</span>
                  <span className="t"><code>{c.name}</code><small>{codeWhere(c)}</small></span>
                  <ChevronRight className="i" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
          {(f.offset > 0 || f.offset + items.length < list.data!.total) && (
            <div className="pager">
              <span className="note">{f.offset + 1}–{f.offset + items.length} of {list.data!.total.toLocaleString()}</span>
              <div className="row tight">
                <button className="btn secondary sm" disabled={f.offset === 0} onClick={() => set({ q: typed, offset: Math.max(0, f.offset - 30) })}><ChevronLeft className="i" /> Previous</button>
                <button className="btn secondary sm" disabled={f.offset + items.length >= list.data!.total} onClick={() => set({ q: typed, offset: f.offset + 30 })}>Next <ChevronRight className="i" /></button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ---- One piece of code ----

const HISTORY_ICON: Record<string, ReactNode> = {
  commit: <GitCommitHorizontal className="i" />, "pull-request": <GitPullRequest className="i" />, issue: <Ticket className="i" />, decision: <Scale className="i" />,
};

function CodeDetail({ projectId, t }: { projectId: string; t: CodeTarget }) {
  const { orgId } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const withHistory = params.get("history") === "true";
  const view = useCodeView(projectId, t, withHistory);
  const can = useCan(projectId);
  const pairing = usePairing(projectId);
  const base = `/o/${encodeURIComponent(orgId!)}/p/${encodeURIComponent(projectId)}`;
  const target = view.data?.target;
  const hist = useHistory(projectId, { symbolKey: target?.symbolKey });
  const open = (it: EvidenceItem, play = false) =>
    navigate(`${base}/artifacts/${encodeURIComponent(it.artifactId)}?seg=${encodeURIComponent(it.segmentId)}${play ? "&play=1" : ""}`, { state: { from: "code" } });
  const [allHistory, setAllHistory] = useState(false);

  if (view.isLoading) return <div className="tile"><ListSkeleton rows={5} /></div>;
  if (view.isError) return <div className="tile"><ErrorState error={view.error} what="The code view" onRetry={() => view.refetch()} /></div>;
  const data = view.data!;
  if (!target) {
    return (
      <div className="tile">
        <Empty icon={<Code2 className="i" />} title="This code is not in the latest scan" action={<Link className="btn secondary" to={`${base}/code`}>Find code</Link>}>
          {t.key ? <><code>{qualifiedName(t.key)}</code> was not found. It may have been renamed or removed, or the repository has not been scanned yet.</> : "Nothing in the latest scan matches this address."}
        </Empty>
      </div>
    );
  }
  const node = codeGraphNodeUrl(pairing, target.symbolKey);
  const entries = [...(hist.data?.entries ?? [])].sort((a, b) => b.at.localeCompare(a.at));
  const shownEntries = allHistory ? entries : entries.slice(0, 6);
  return (
    <>
      <Link className="btn quiet sm backLink" to={`${base}/code`}><ChevronLeft className="i" /> Find code</Link>
      <section className="card codeHead">
        <div className="codeTitle">
          <span className="codeIcon" aria-hidden><Code2 className="i" /></span>
          <div>
            <h2><code>{target.name}</code></h2>
            <p className="codeFqn">{qualifiedName(target.symbolKey)}</p>
            <p className="note">{codeWhere(target)}</p>
          </div>
          <Pill plain>{codeKindLabel(target.kind)}</Pill>
        </div>
        <div className="row tight codeActs">
          {node ? (
            <ExternalLink href={node}>Open in the code graph</ExternalLink>
          ) : (
            <span className="note">This project is not paired with a code graph, so the code itself opens from there once it is.</span>
          )}
          <CopyButton text={stableCodeAddress(window.location.origin, projectId, target.symbolKey)} label="Copy link to this view" variant="quiet" />
        </div>
        {data.related.length > 0 && (
          <div className="codeRelated">
            <span className="label">{target.kind === "method" ? "Its class" : "Its members"}</span>
            <div className="codeRefs">
              {data.related.map((r: CodeMention) => (
                <Link key={r.symbolKey} className="chip" to={codeViewPath(base, r.symbolKey)}>{r.name}</Link>
              ))}
              {data.relatedTotal > data.related.length && <span className="note">+{data.relatedTotal - data.related.length} more</span>}
            </div>
          </div>
        )}
      </section>

      <div className="codeCols">
        <section>
          <div className="row tight codeEvHead">
            <h2 className="secTitle">What the project knows</h2>
            <label className="check">
              <input type="checkbox" checked={withHistory} onChange={(e) => {
                const p = new URLSearchParams(params);
                if (e.target.checked) p.set("history", "true");
                else p.delete("history");
                setParams(p, { replace: true });
              }} />
              <span>Include replaced content</span>
            </label>
          </div>
          {data.status === "insufficient" ? (
            <Insufficient tried={data.tried} suggestions={data.suggestions} />
          ) : (
            <ol className="evList">
              {data.items.map((it, i) => (
                <EvidenceCard key={it.segmentId} n={i + 1} item={it} q="" onOpen={open} projectId={projectId} queryId={data.queryId} canMark={can.write} />
              ))}
            </ol>
          )}
        </section>
        <aside className="tile codeHist">
          <div className="listHead">
            <h2><History className="i" aria-hidden /> History</h2>
            {entries.length > 0 && <span className="note">{entries.length}{hist.data?.truncated ? "+" : ""}</span>}
          </div>
          {hist.isLoading ? <ListSkeleton rows={4} /> : hist.isError ? <ErrorState error={hist.error} what="The history" onRetry={() => hist.refetch()} /> : !entries.length ? (
            <p className="note">No commits, pull requests, tickets or decisions are linked to this code yet.</p>
          ) : (
            <>
              <ul className="list histList">
                {shownEntries.map((e) => (
                  <li key={e.id} className="withIcon">
                    <span className="histIcon" aria-hidden>{HISTORY_ICON[e.kind] ?? <FileText className="i" />}</span>
                    {e.type === "artifact" ? (
                      <Link className="t" to={`${base}/artifacts/${encodeURIComponent(e.id)}`} state={{ from: "code" }}>{e.title}<small>{artifactKindLabel(e.kind)} · {day(e.at)}</small></Link>
                    ) : (
                      <Link className="t" to={`${base}/decisions?tab=decisions&q=${encodeURIComponent(e.title)}`}>{e.title}<small>decision · {day(e.at)}</small></Link>
                    )}
                    <ChevronRight className="i dim" aria-hidden />
                  </li>
                ))}
              </ul>
              {entries.length > 6 && <button className="btn quiet sm" onClick={() => setAllHistory(!allHistory)}>{allHistory ? "Show fewer" : `Show all ${entries.length}`}</button>}
            </>
          )}
        </aside>
      </div>
    </>
  );
}
