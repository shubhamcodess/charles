import { useMutation } from "@tanstack/react-query";
import { AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Cloud, Image as ImageIcon, Layers, Play, Search, ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, projectHeader, unwrap } from "../api/client";
import { useAsk, useCan, useSearch, useSources, type EvidenceItem, type EvidencePack } from "../api/queries";
import { absolute, fmt, timeAgo } from "../lib/format";
import { ARTIFACT_KIND_LIST, artifactKindLabel, safeHttpUrl } from "../lib/jobs";
import { askBody } from "../lib/evidence";
import { partialText } from "../lib/sources";
import { askFilterFrom, askFilterParams, citeWhere, clock, FEATURES, highlight, pct, SEARCH_PAGE, SEGMENT_STATUS, VERIFICATION, type AskFilter } from "../lib/evidence";
import { Empty, ErrorState, ExternalLink, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { codeName } from "../lib/verify";
import { AiMark } from "../ui/AiMark";
import { CodeLinks } from "../ui/CodeLink";
import { Select } from "../ui/Select";
import { useIds, useResolved } from "../shell/useScope";
import { urlId } from "../lib/ids";

type Mark = "up" | "down";

/** Ask a question or search, and read ranked, cited evidence that opens at the cited place. */
export function AskPage() {
  const { orgId, projectId } = useIds();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const asked = askFilterFrom(params);
  const sourceKey = useResolved("source", projectId, asked.source);
  const f = { ...asked, ...(asked.source ? { source: sourceKey ?? asked.source } : {}) };
  const [typed, setTyped] = useState(f.q);
  const [pageId, setPageId] = useState(f.pageId ?? "");
  useEffect(() => setPageId(f.pageId ?? ""), [f.pageId, f.source]);
  useEffect(() => setTyped(f.q), [f.q]);
  const sources = useSources(projectId);
  const can = useCan(projectId);
  const selected = sources.data?.find(source => source.id === sourceKey || source.id === asked.source);
  const unresolved = Boolean(asked.source && !selected);
  const pilot = selected?.kind === "confluence" && selected.route === "rest-token" && selected.root.scopeMode === "single" ? selected.root.pageId : undefined;
  const canCompare = selected?.counts && selected.hasCredential && selected.root.liveRead === "true" && pilot && pilot === f.pageId && !f.history && !f.asOf;
  const ask = useAsk(unresolved ? undefined : projectId, f);
  const search = useSearch(unresolved ? undefined : projectId, f);
  const res = f.mode === "ask" ? ask : search;
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const set = (patch: Partial<AskFilter>) => setParams(askFilterParams({ ...f, offset: 0, ...patch }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const nextPage = f.mode === "search" ? f.pageId : selected?.kind === "confluence" ? pageId || undefined : undefined;
    if (typed.trim() === f.q && nextPage === f.pageId && !unresolved) void res.refetch();
    else set({ q: typed, pageId: nextPage });
  };
  const open = (it: EvidenceItem, play = false, preview = false) =>
    navigate(`${base}/artifacts/${urlId(it.artifactId)}?seg=${urlId(it.segmentId)}${play ? "&play=1" : ""}${preview ? "&view=index" : ""}`, { state: { from: "results" } });

  const items = (f.mode === "ask" ? ask.data?.items : search.data?.items) ?? [];
  const queryId = f.mode === "ask" ? ask.data?.queryId : search.data?.queryId;

  return (
    <div className="page">
      <PageHead title="Ask and search" actions={selected && <button className="btn secondary" onClick={() => navigate(`${base}/sources/${urlId(selected.id)}`)}>Source status <ChevronRight className="i" /></button>} />
      <form className="tile askForm" onSubmit={submit} role="search">
        <div className="seg" role="group" aria-label="Mode">
          {(["ask", "search"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={f.mode === m} onClick={() => set({ mode: m, q: typed })}>
              {m === "ask" ? "Ask a question" : "Search passages"}
            </button>
          ))}
        </div>
        <div className="askRow">
          <label className="searchBox askBox">
            {f.mode === "ask" ? <AiMark /> : <Search className="i" aria-hidden />}
            <input
              className="input"
              autoFocus={!f.q}
              placeholder={f.mode === "ask" ? "Which approver do refunds over 500 euros need?" : "Words to find, such as outbox or refund"}
              aria-label={f.mode === "ask" ? "Question" : "Search words"}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              maxLength={2000}
            />
          </label>
          <button className="btn primary" type="submit" disabled={!typed.trim()}>{f.mode === "ask" ? "Ask" : "Search"}</button>
        </div>
        <div className="row tight askFilters">
          <Select className="sm" label="Source" value={f.source ?? ""} onChange={(v) => {
            const next = sources.data?.find(source => source.id === v);
            set({ q: typed, source: v || undefined, pageId: next?.kind === "confluence" && next.root.scopeMode === "single" ? next.root.pageId : undefined });
          }}
            search={(sources.data?.length ?? 0) > 8} searchPlaceholder="Find a source"
            options={[{ value: "", label: "Every source" }, ...(sources.data ?? []).map((s) => ({ value: s.id, label: s.name }))]} />
          {f.mode === "ask" && <Select className="sm" label="Evidence budget" value={String(f.budgetTokens ?? "")} onChange={value => set({ budgetTokens: Number(value) || undefined })}
            options={[{ value: "", label: "Default budget" }, ...[500, 1000, 2000, 4000].map(value => ({ value: String(value), label: `${fmt(value)} tokens` }))]} />}
          {f.mode === "ask" && selected?.kind === "confluence" && (
            <label className="dateField"><span>Page ID</span>
              <input className="input sm" aria-label="Confluence page ID" inputMode="numeric" pattern="[1-9][0-9]*" maxLength={24} placeholder="All pages" value={pageId} onChange={event => setPageId(event.target.value)} />
            </label>
          )}
          {f.mode === "search" && (
            <Select className="sm" label="Kind" value={f.kinds[0] ?? ""} onChange={(v) => set({ q: typed, kinds: v ? [v] : [] })}
              options={[{ value: "", label: "Every kind" }, ...ARTIFACT_KIND_LIST.map((k) => ({ value: k, label: artifactKindLabel(k, true) }))]} />
          )}
          <label className="dateField">
            <span>As of</span>
            <input className="input sm" type="date" aria-label="As of date" value={f.asOf ?? ""} max={new Date().toISOString().slice(0, 10)} onChange={(e) => set({ q: typed, asOf: e.target.value || undefined })} />
          </label>
          <label className="check">
            <input type="checkbox" checked={f.history} onChange={(e) => set({ q: typed, history: e.target.checked })} />
            <span>Include replaced content</span>
          </label>
        </div>
      </form>

      {f.mode === "ask" && !unresolved && ask.data && !ask.isError && (
        <div className="row tight askFilters" role="status">
          <Pill tone="info">Indexed evidence</Pill>
          <span className="note">{fmt(ask.data.usedTokens)} / {fmt(ask.data.budgetTokens)} tokens</span>
          <span className="note">{ask.isFetching ? "Refreshing" : `${fmt(ask.data.elapsedMs)} ms request`}</span>
          {f.pageId && <span className="note">Page {f.pageId}</span>}
          {ask.data.truncated && <Pill tone="info">Budget reached</Pill>}
        </div>
      )}
      {canCompare && f.mode === "ask" && ask.data && !ask.isError && !ask.isFetching && typed.trim() === f.q && pageId === f.pageId && (
        <LiveComparison key={`${projectId}:${ask.data.queryId}`} projectId={projectId!} filter={f} />
      )}
      {unresolved ? (
        <div className="tile">{sources.isLoading ? <ListSkeleton rows={2} /> : <Empty icon={<AlertTriangle className="i" />} title="Source unavailable">Select an available source.</Empty>}</div>
      ) : !f.q ? (
        <div className="tile">
          <Empty icon={<AiMark />} title="Ask what the project knows">
            Ask in a sentence and you get the passages that answer it, each with where it sits and why it ranks. Search finds passages by their words, with the kind and source you pick.
          </Empty>
        </div>
      ) : res.isLoading ? (
        <div className="tile"><ListSkeleton rows={4} /></div>
      ) : res.isError ? (
        <div className="tile"><ErrorState error={res.error} what={f.mode === "ask" ? "The answer" : "The search"} onRetry={() => res.refetch()} /></div>
      ) : f.mode === "ask" && ask.data?.status === "insufficient" ? (
        <Insufficient tried={ask.data.tried} suggestions={ask.data.suggestions} />
      ) : items.length === 0 ? (
        <div className="tile">
          <Empty icon={<Search className="i" />} title="No passages match">Try other words, every source, or include replaced content.</Empty>
        </div>
      ) : (
        <>
          <p className="note resultNote">
            {f.mode === "ask"
              ? `${items.length} cited ${items.length === 1 ? "passage" : "passages"}${ask.data?.truncated ? ", the strongest that fit" : ""}${ask.data?.query.asOf ? `, as of ${f.asOf}` : ""}.`
              : `Results ${f.offset + 1}–${f.offset + items.length}.`}
          </p>
          <ol className="evList">
            {items.map((it, i) => (
              <EvidenceCard key={`${queryId}:${it.segmentId}`} n={f.offset + i + 1} item={it} q={f.q} onOpen={open} onPreview={f.history || f.asOf ? undefined : () => open(it, false, true)} projectId={projectId!} queryId={queryId} canMark={can.write} />
            ))}
          </ol>
          {f.mode === "ask" && ask.data && ask.data.tried.length > 0 && <Tried tried={ask.data.tried} />}
          {f.mode === "search" && (f.offset > 0 || search.data?.nextOffset !== undefined) && (
            <div className="pager">
              <span className="note">{SEARCH_PAGE} per page</span>
              <div className="row tight">
                <button className="btn secondary sm" disabled={f.offset === 0} onClick={() => set({ offset: Math.max(0, f.offset - SEARCH_PAGE) })}><ChevronLeft className="i" /> Better matches</button>
                <button className="btn secondary sm" disabled={search.data?.nextOffset === undefined} onClick={() => set({ offset: search.data?.nextOffset ?? f.offset })}>More results <ChevronRight className="i" /></button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LiveComparison({ projectId, filter }: { projectId: string; filter: AskFilter }) {
  const live = useMutation({
    gcTime: 0, retry: false,
    mutationFn: () => unwrap<EvidencePack>(api.POST("/api/v1/ask", { params: projectHeader(projectId), body: { ...askBody(filter), mode: "live" } } as never)),
  });
  const result = live.data;
  return (
    <section aria-label="Live comparison">
      <div className="row tight askFilters">
        <button className="btn secondary sm" disabled={live.isPending} onClick={() => live.mutate()}>
          <Cloud className="i" /> {live.isPending ? "Reading page" : "Compare live page"}
        </button>
        {(result || live.isError) && <button className="btn quiet sm" onClick={() => live.reset()}>Dismiss</button>}
      </div>
      {live.isError && <ErrorState error={live.error} what="Live comparison" onRetry={() => live.mutate()} />}
      {result && result.retrieval !== "live" && <p role="status" className="note">Live page unavailable. Indexed results are unchanged.</p>}
      {result?.retrieval === "live" && <>
        <div className="row tight askFilters" role="status"><Pill tone="info">Live page body</Pill>
          <span className="note">{fmt(result.usedTokens)} tokens · {result.coverage?.attempts ?? 0} upstream requests</span>
          {!!result.coverage?.partialFields.length && <span className="note">Not included: {partialText(result.coverage.partialFields)}</span>}
        </div>
        {result.items.length === 0 && <p className="note">No matching evidence in the live page body.</p>}
        {result.items.map(item => {
          const href = safeHttpUrl(item.url);
          return <article className="tile evCard" key={item.segmentId}>
            <div className="evHead"><b>{item.title}</b>{href && <ExternalLink href={href} variant="secondary" label="Open live page">Open source</ExternalLink>}</div>
            <small className="evWhere">{citeWhere(item.locator, item.title)}</small><p className="evText">{item.text}</p>
          </article>;
        })}
      </>}
    </section>
  );
}

export function Insufficient({ tried, suggestions }: { tried: string[]; suggestions: string[] }) {
  return (
    <div className="tile insuff">
      <div className="insuffHead">
        <AlertTriangle className="i" aria-hidden />
        <div>
          <b>Not enough to answer this</b>
          <span>Nothing found passed the relevance check, so no weak results are shown.</span>
        </div>
      </div>
      {suggestions.length > 0 && (
        <ul className="plainList">
          {suggestions.map((s) => <li key={s}>{s}</li>)}
        </ul>
      )}
      <Tried tried={tried} open />
    </div>
  );
}

function Tried({ tried, open }: { tried: string[]; open?: boolean }) {
  return (
    <details className="tried" open={open}>
      <summary><ChevronDown className="i" aria-hidden /> What was searched ({tried.length})</summary>
      <ul>{tried.map((t, i) => <li key={i}>{t}</li>)}</ul>
    </details>
  );
}

export function EvidenceCard({ n, item, q, onOpen, onPreview, projectId, queryId, canMark }: { n: number; item: EvidenceItem; q: string; onOpen: (it: EvidenceItem, play?: boolean) => void; onPreview?: () => void; projectId: string; queryId?: string; canMark: boolean }) {
  const [why, setWhy] = useState(false);
  const [full, setFull] = useState(false);
  const [mark, setMark] = useState<Mark>();
  const toast = useToast();
  const send = useMutation({
    mutationFn: (m: Mark) => unwrap(api.POST("/api/v1/feedback", { params: projectHeader(projectId), body: { queryId, [m === "up" ? "helpful" : "unhelpful"]: [item.segmentId] } } as never)),
    onSuccess: (_d, m) => {
      setMark(m);
      toast(m === "up" ? "Marked helpful: it ranks higher next time" : "Marked not helpful");
    },
    onError: (e) => toast((e as Error).message, "bad"),
  });
  const where = citeWhere(item.locator, item.title);
  const status = SEGMENT_STATUS[item.status];
  const ver = VERIFICATION[item.verification];
  const long = item.text.length > 420;
  const text = !long || full ? item.text : `${item.text.slice(0, 400).replace(/\s+\S*$/, "")} …`;
  const timed = item.locator.timeStart !== undefined;
  return (
    <li className="tile evCard">
      <div className="evHead">
        <span className="evNum" aria-label={`Result ${n}`}>{n}</span>
        <div className="evTitle">
          <button className="titleBtn" onClick={() => onOpen(item)}>{item.title}<ChevronRight className="i" aria-hidden /></button>
          <small className="evWhere">{[artifactKindLabel(item.kind), item.repo, where].filter(Boolean).join(" · ")}</small>
        </div>
        <div className="evPills">
          {status && <Pill tone={status.tone}>{status.label}</Pill>}
          {item.verification !== "unverified" && ver && <Pill tone={ver.tone}>{ver.label}</Pill>}
        </div>
      </div>
      <p className="evText">
        {highlight(text, q).map((p, i) => (p.hit ? <mark key={i}>{p.t}</mark> : <span key={i}>{p.t}</span>))}
      </p>
      {long && <button className="btn quiet sm moreBtn" aria-expanded={full} onClick={() => setFull(!full)}><ChevronDown className={`i turn${full ? " on" : ""}`} /> {full ? "Show less" : "Show the whole passage"}</button>}
      {(item.needsVerification || item.missingSymbols?.length) && (
        <p className="evWarn">
          <AlertTriangle className="i" aria-hidden />
          {item.missingSymbols?.length ? `Names code that is no longer in the latest scan: ${item.missingSymbols.map(codeName).join(", ")}.` : "Talks about code and hasn't been checked against it yet, so check before relying on it."}
        </p>
      )}
      {item.code?.length ? <CodeLinks code={item.code} /> : null}
      <div className="evFoot">
        <div className="row tight">
          {onPreview && <button className="btn quiet sm" onClick={onPreview}><Layers className="i" /> Indexed preview</button>}
          {timed && <button className="btn secondary sm" onClick={() => onOpen(item, true)}><Play className="i" /> Play from {clock(item.locator.timeStart!)}</button>}
          {item.locator.box && <button className="btn secondary sm" onClick={() => onOpen(item)}><ImageIcon className="i" /> Show on the picture</button>}
          <button className="btn quiet sm" aria-expanded={why} onClick={() => setWhy(!why)}><ChevronDown className={`i turn${why ? " on" : ""}`} /> Why it ranks</button>
          <span className="note evDate" title={absolute(item.updatedAt ?? item.validFrom)}>{timeAgo(item.updatedAt ?? item.validFrom)}</span>
        </div>
        {queryId && (
          <div className="row tight fbBtns" title={canMark ? undefined : "Marking results needs a key with the write scope"}>
            <button className={`btn quiet sm icon${mark === "up" ? " pressed" : ""}`} aria-pressed={mark === "up"} aria-label="Helpful" disabled={!canMark || send.isPending || !!mark} onClick={() => send.mutate("up")}><ThumbsUp className="i" /></button>
            <button className={`btn quiet sm icon${mark === "down" ? " pressed" : ""}`} aria-pressed={mark === "down"} aria-label="Not helpful" disabled={!canMark || send.isPending || !!mark} onClick={() => send.mutate("down")}><ThumbsDown className="i" /></button>
          </div>
        )}
      </div>
      {why && (
        <div className="whyPanel">
          <div className="whyScore"><b>{item.score.toFixed(3)}</b><span>score, from these parts</span></div>
          <ul className="featList">
            {FEATURES.filter((x) => item.features[x.key] !== undefined).map((x) => (
              <li key={x.key} className={x.penalty && item.features[x.key]! > 0 ? "pen" : ""} title={x.hint}>
                <span>{x.label}</span>
                <span className="bar"><i style={{ width: pct(item.features[x.key]) }} /></span>
                <span className="num">{pct(item.features[x.key])}</span>
              </li>
            ))}
          </ul>
          {item.why.length > 0 && <p className="whyLines">{item.why.join(" · ")}</p>}
        </div>
      )}
    </li>
  );
}
