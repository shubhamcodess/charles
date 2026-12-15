import { ArrowLeft, ChevronLeft, ChevronRight, FileText, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useArtifacts, useSources } from "../api/queries";
import { absolute, timeAgo } from "../lib/format";
import { ARTIFACT_KIND_LIST, artifactKindLabel, PAGE_SIZE, rangeText, safeHttpUrl } from "../lib/jobs";
import { Empty, ErrorState, ExternalLink, ListSkeleton, PageHead } from "../ui/States";

/** What the project holds, filtered by source, kind and title; the place each count opens. */
export function ArtifactsPage() {
  const { orgId, projectId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const source = params.get("source") ?? undefined;
  const kind = params.get("kind") ?? undefined;
  const q = params.get("q") ?? "";
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
  const [typed, setTyped] = useState(q);
  useEffect(() => setTyped(q), [q]);
  const list = useArtifacts(projectId, { limit: PAGE_SIZE, offset, ...(source ? { source } : {}), ...(kind ? { kind } : {}), ...(q ? { q } : {}) });
  const sources = useSources(projectId);
  const base = orgId && projectId ? `/o/${encodeURIComponent(orgId)}/p/${encodeURIComponent(projectId)}` : "";
  const sourceName = (id: string) => sources.data?.find((s) => s.id === id)?.name;
  const set = (patch: Record<string, string | undefined>) => {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries({ source, kind, q: q || undefined, ...patch })) if (v) next[k] = v;
    setParams(next);
  };
  // Typing narrows the list after a short pause, without a reload per key.
  useEffect(() => {
    if (typed === q) return;
    const t = setTimeout(() => set({ q: typed.trim() || undefined, offset: undefined }), 300);
    return () => clearTimeout(t);
  });
  const items = list.data?.items ?? [];
  const named = source ? sourceName(source) : undefined;

  return (
    <div className="page">
      {source && <button className="btn quiet sm backBtn" onClick={() => navigate(`${base}/sources/${encodeURIComponent(source)}`)}><ArrowLeft className="i" /> {named ?? "Source"}</button>}
      <PageHead
        title={kind ? artifactKindLabel(kind, true) : "Items"}
        desc={named ? `What was read from ${named}, newest first.` : "Everything the project has read from its sources that you may see, newest first."}
      />
      <div className="tile">
        <div className="jobBar">
          <label className="searchBox">
            <Search className="i" aria-hidden />
            <input className="input sm" type="search" placeholder="Words in the title" aria-label="Words in the title" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </label>
          <div className="row tight jobFilters">
            <select className="input sm" aria-label="Kind" value={kind ?? ""} onChange={(e) => set({ kind: e.target.value || undefined, offset: undefined })}>
              <option value="">Every kind</option>
              {kind && !(ARTIFACT_KIND_LIST as readonly string[]).includes(kind) && <option value={kind}>{artifactKindLabel(kind, true)}</option>}
              {ARTIFACT_KIND_LIST.map((k) => <option key={k} value={k}>{artifactKindLabel(k, true)}</option>)}
            </select>
            <select className="input sm" aria-label="Source" value={source ?? ""} onChange={(e) => set({ source: e.target.value || undefined, offset: undefined })}>
              <option value="">Every source</option>
              {(sources.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        </div>
        <div className="screen">
          {list.isLoading ? (
            <ListSkeleton rows={5} />
          ) : list.isError ? (
            <ErrorState error={list.error} what="Items" onRetry={() => list.refetch()} />
          ) : items.length === 0 ? (
            <Empty icon={<FileText className="i" />} title={q || kind || source ? "Nothing matches" : "Nothing read yet"}>
              {q || kind || source ? "Try other words, another kind or another source." : "Add a source and sync it, and what it reads is listed here."}
            </Empty>
          ) : (
            <table className="tbl">
              <thead>
                <tr><th>Title</th><th className="hideSm">Kind</th><th className="hideSm">Source</th><th className="hideSm">Updated</th><th aria-label="Actions" /></tr>
              </thead>
              <tbody>
                {items.map((a) => {
                  const url = safeHttpUrl(a.url);
                  return (
                    <tr key={a.id}>
                      <td>
                        <button className="titleBtn" onClick={() => navigate(`${base}/artifacts/${encodeURIComponent(a.id)}`)}>{a.title}<ChevronRight className="i" aria-hidden /></button>
                        <small>{a.repo ? `${a.repo} · ` : ""}version {a.version}{a.status !== "live" ? ` · ${a.status}` : ""}</small>
                      </td>
                      <td className="hideSm">{artifactKindLabel(a.kind)}</td>
                      <td className="hideSm">{sourceName(a.sourceId) ?? a.sourceId}</td>
                      <td className="hideSm" title={absolute(a.updatedAt)}>{timeAgo(a.updatedAt)}</td>
                      <td className="act">{url && <ExternalLink href={url} variant="quiet" label={`Open ${a.title} where it lives`}>Open</ExternalLink>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        {list.data && list.data.total > 0 && (
          <div className="pager">
            <span className="note">{rangeText(offset, items.length, list.data.total)}</span>
            <div className="row tight">
              <button className="btn secondary sm" disabled={offset === 0} onClick={() => set({ offset: offset - PAGE_SIZE > 0 ? String(offset - PAGE_SIZE) : undefined })}><ChevronLeft className="i" /> Newer</button>
              <button className="btn secondary sm" disabled={offset + PAGE_SIZE >= list.data.total} onClick={() => set({ offset: String(offset + PAGE_SIZE) })}>Older <ChevronRight className="i" /></button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
