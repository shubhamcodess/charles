import { ApiError } from "../api/client";
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, FileText, History, Layers, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useMediaLink, useReader, type ReaderSegment } from "../api/queries";
import { absolute, fmt, timeAgo } from "../lib/format";
import { artifactKindLabel, modalityLabel, safeHttpUrl } from "../lib/jobs";
import { boxStyle, citeWhere, clock, SEGMENT_STATUS, VERIFICATION, wordDiff } from "../lib/evidence";
import { Empty, ErrorState, ExternalLink, ListSkeleton, PageHead, Pill } from "../ui/States";
import { NotFound } from "./NotFound";
import { useIds, useResolved } from "../shell/useScope";
import { urlId } from "../lib/ids";

/**
 * One artifact, opened at the cited passage: its text by section with each passage's place, earlier
 * versions and what changed, the picture with the cited region drawn, or the recording with its
 * transcript beside it, playing from the cited second.
 */
export function ReaderPage() {
  const { orgId, projectId, artifactId } = useIds();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const seg = useResolved("segment", projectId, params.get("seg"));
  const preview = params.get("view") === "index";
  const history = !preview && params.get("history") === "1";
  const offsetParam = preview && params.get("history") === "1" ? null : params.get("offset");
  const offset = offsetParam !== null ? Math.max(0, Math.floor(Number(offsetParam) || 0)) : undefined;
  // Opened from a citation, the page starts at the cited passage (one before it, for context).
  const readId = offset === undefined && params.get("seg") ? seg : artifactId;
  const page = useReader(projectId, readId, { ...(offset !== undefined ? { offset } : {}), history });
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const fromResults = (location.state as { from?: string } | null)?.from === "results";
  const set = (patch: Record<string, string | undefined>) => {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries({ seg, history: history ? "1" : undefined, view: preview ? "index" : undefined, offset: offsetParam ?? undefined, ...patch })) if (v) next[k] = v;
    setParams(next, { replace: true, state: location.state });
  };

  const d = page.data;
  const segs = d?.segments ?? [];
  const cited = segs.find((s) => s.id === seg);
  const timed = segs.some((s) => s.locator.timeStart !== undefined);
  const mediaId = d && (d.artifact.media || cited?.media) ? (cited && (cited.media || cited.locator.timeStart !== undefined || cited.locator.box) ? cited.id : d.artifact.id) : undefined;

  // Bring the cited passage into view once it is on the page.
  useEffect(() => {
    if (!cited) return;
    document.getElementById(`seg-${cited.id}`)?.scrollIntoView({ block: "center" });
    // Scroll when the cited passage or the preview changes, not each time the page data is refetched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cited?.id, preview]);

  const url = safeHttpUrl(d?.artifact.url);
  const back = fromResults ? (
    <button className="btn quiet sm backBtn" onClick={() => navigate(-1)}><ArrowLeft className="i" /> Back to results</button>
  ) : (
    <button className="btn quiet sm backBtn" onClick={() => navigate(`${base}/artifacts`)}><ArrowLeft className="i" /> Items</button>
  );

  if (page.isLoading) return <div className="page">{back}<div className="tile"><ListSkeleton rows={6} /></div></div>;
  // An item this key can't read answers 404 like one that isn't there; both read as an address with nothing at it.
  if (page.error instanceof ApiError && page.error.status === 404) return <NotFound />;
  if (page.isError || !d)
    return (
      <div className="page">
        {back}
        <div className="tile"><ErrorState error={page.error} what="This item" onRetry={() => page.refetch()} /></div>
      </div>
    );

  const first = d.offset + 1;
  // The server pages over every row it returns, earlier versions included, so the count does too.
  const last = d.offset + segs.length;
  return (
    <div className="page">
      {back}
      <PageHead
        title={d.artifact.title}
        desc={[artifactKindLabel(d.artifact.kind), d.artifact.repo, `version ${d.artifact.version}`, d.artifact.updatedAt ? `updated ${timeAgo(d.artifact.updatedAt)}` : undefined, d.artifact.status !== "live" ? d.artifact.status : undefined].filter(Boolean).join(" · ")}
        actions={
          <div className="row tight" style={{ flexWrap: "wrap" }}>
            <button className="btn secondary sm" onClick={() => set({ view: preview ? undefined : "index", history: undefined, offset: history ? undefined : offsetParam ?? undefined })}>
              {preview ? <FileText className="i" /> : <Layers className="i" />} {preview ? "Reading view" : "Indexed preview"}
            </button>
            {!preview && <button className="btn secondary sm" aria-pressed={history} onClick={() => set({ history: history ? undefined : "1", offset: undefined })}><History className="i" /> {history ? "Hide earlier versions" : "Show earlier versions"}</button>}
            {url && <ExternalLink href={url} variant="secondary" label={`Open ${d.artifact.title} where it lives`}>Open where it lives</ExternalLink>}
          </div>
        }
      />
      {mediaId ? (
        <MediaView projectId={projectId!} mediaId={mediaId} segs={segs} cited={cited} autoplay={params.get("play") === "1"} timed={timed} />
      ) : null}
      {(preview || !timed || !mediaId) && (
        <div className="tile">
          {preview && segs.length > 0 && (
            <div className="listHead"><h2>Indexed passages</h2><span className="note">{fmt(segs.reduce((total, segment) => total + segment.tokenCount, 0))} tokens on this page</span></div>
          )}
          <div className="screen readText">
            {segs.length === 0 ? (
              <Empty icon={<FileText className="i" />} title="Nothing to read">This item holds no passages.</Empty>
            ) : preview ? (
              <div className="passages">
                {segs.map((segment, index) => (
                  <section key={segment.id} className="passageGroup">
                    <div className="segMeta">
                      <b>#{d.offset + index + 1}</b>
                      <Pill tone="info">{modalityLabel(segment.modality)}</Pill>
                      <small>{fmt(segment.tokenCount)} tokens</small>
                    </div>
                    {segment.locator.headingPath?.length ? <h3>{segment.locator.headingPath.join(" › ")}</h3> : null}
                    <Passage s={segment} title={d.artifact.title} cited={segment.id === seg} />
                  </section>
                ))}
              </div>
            ) : (
              <Passages segs={segs} title={d.artifact.title} citedId={seg} history={history} />
            )}
          </div>
          <div className="pager">
            <span className="note">{history ? "Passages and earlier versions" : "Passages"} {segs.length ? `${first}–${last} of ${d.total}` : `0 of ${d.total}`}</span>
            <div className="row tight">
              {d.offset > 0 && <button className="btn secondary sm" onClick={() => set({ offset: "0", seg: undefined })}>From the start</button>}
              <button className="btn secondary sm" disabled={d.offset === 0} onClick={() => set({ offset: String(Math.max(0, d.offset - Math.max(1, last - first + 1))) })}><ChevronLeft className="i" /> Earlier</button>
              <button className="btn secondary sm" disabled={d.nextOffset === undefined} onClick={() => set({ offset: String(d.nextOffset ?? d.offset) })}>Later <ChevronRight className="i" /></button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The text by section; each passage keeps its place, and earlier versions show what changed. */
function Passages({ segs, title, citedId, history }: { segs: ReaderSegment[]; title: string; citedId?: string; history: boolean }) {
  // Current passages in order, each with the versions it replaced.
  const groups = useMemo(() => {
    const by = new Map<number, ReaderSegment[]>();
    for (const s of segs) by.set(s.ordinal, [...(by.get(s.ordinal) ?? []), s]);
    return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([, all]) => {
      const current = all.find((s) => !s.validTo);
      const earlier = all.filter((s) => s.validTo).sort((a, b) => (b.validTo ?? "").localeCompare(a.validTo ?? ""));
      return { current, earlier };
    });
  }, [segs]);
  let lastHead = "";
  return (
    <div className="passages">
      {groups.map(({ current, earlier }, gi) => {
        const lead = current ?? earlier[0]!;
        const head = (lead.locator.headingPath ?? []).filter((h, i) => !(i === 0 && h === title)).join(" › ");
        const showHead = head && head !== lastHead;
        lastHead = head || lastHead;
        return (
          <section key={gi} className="segGroup">
            {showHead && <h3 className="segHead">{head}</h3>}
            {current ? <Passage s={current} title={title} cited={current.id === citedId || earlier.some((e) => e.id === citedId)} /> : <p className="note">This passage was removed{earlier[0]?.validTo ? ` on ${absolute(earlier[0].validTo)}` : ""}.</p>}
            {history &&
              earlier.map((e, i) => {
                const newer = i === 0 ? current : earlier[i - 1];
                return (
                  <details key={e.id} className="olderVer" open={e.id === citedId}>
                    <summary><ChevronDown className="i" aria-hidden /> Earlier version, replaced {e.validTo ? absolute(e.validTo) : ""}</summary>
                    <p className="diff">
                      {newer
                        ? wordDiff(e.text, newer.text).map((p, k) => (p.op === "same" ? <span key={k}>{p.t}</span> : p.op === "add" ? <ins key={k}>{p.t}</ins> : <del key={k}>{p.t}</del>))
                        : <del>{e.text}</del>}
                    </p>
                  </details>
                );
              })}
          </section>
        );
      })}
    </div>
  );
}

function Passage({ s, title, cited }: { s: ReaderSegment; title: string; cited: boolean }) {
  const where = citeWhere({ ...s.locator, headingPath: [] }, title);
  const status = SEGMENT_STATUS[s.status];
  const ver = s.verification !== "unverified" ? VERIFICATION[s.verification] : undefined;
  return (
    <div id={`seg-${s.id}`} className={`segBlock${cited ? " cited" : ""}`}>
      {cited && <span className="citedTag">Cited</span>}
      <p>{s.text}</p>
      {(where || status || ver) && (
        <div className="segMeta">
          {where && <small>{where}</small>}
          {status && <Pill tone={status.tone}>{status.label}</Pill>}
          {ver && <Pill tone={ver.tone}>{ver.label}</Pill>}
        </div>
      )}
    </div>
  );
}

/** The picture with the cited region drawn, or the recording with its transcript beside it. */
function MediaView({ projectId, mediaId, segs, cited, autoplay, timed }: { projectId: string; mediaId: string; segs: ReaderSegment[]; cited?: ReaderSegment; autoplay: boolean; timed: boolean }) {
  const link = useMediaLink(projectId, mediaId);
  const player = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [now, setNow] = useState(cited?.locator.timeStart ?? 0);
  const [size, setSize] = useState<{ w: number; h: number }>();
  if (link.isLoading) return <div className="tile mediaTile"><div className="sk mediaSk" /></div>;
  if (link.isError || !link.data) return <div className="tile mediaTile"><ErrorState error={link.error} what="The picture or recording" onRetry={() => link.refetch()} /></div>;
  const type = link.data.contentType;
  const src = link.data.url;
  const seek = (t: number) => {
    const p = player.current;
    if (!p) return;
    p.currentTime = t;
    void p.play().catch(() => {});
  };

  if (type.startsWith("image/")) {
    const boxes = segs.filter((s) => s.locator.box);
    return (
      <div className="tile mediaTile">
        <div className="boxWrap">
          <img src={src} alt={cited ? `The picture, with the cited region marked: ${cited.text.slice(0, 120)}` : "The picture"} onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
          {size &&
            boxes.map((s) => {
              const st = boxStyle(s.locator.box, size.w, size.h);
              return st ? <span key={s.id} className={`boxMark${s.id === cited?.id ? " on" : ""}`} style={st} title={s.text.slice(0, 160)} /> : null;
            })}
        </div>
        {cited?.locator.box && <p className="note mediaNote">The marked region is what the citation points at.</p>}
      </div>
    );
  }

  const video = type.startsWith("video/");
  const moments = segs.filter((s) => s.locator.timeStart !== undefined);
  const active = [...moments].reverse().find((s) => (s.locator.timeStart ?? 0) <= now + 0.25);
  return (
    <div className={`tile mediaTile${timed ? " withTranscript" : ""}`}>
      <div className="playerCol">
        {video ? (
          <video ref={player} src={src} controls preload="metadata" autoPlay={autoplay} onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)} />
        ) : (
          <audio ref={player} src={src} controls preload="metadata" autoPlay={autoplay} onTimeUpdate={(e) => setNow(e.currentTarget.currentTime)} />
        )}
        {link.data.timeStart !== undefined && (
          <p className="note mediaNote">
            Opens at {clock(link.data.timeStart)}, the cited moment.
            <button className="btn quiet sm" onClick={() => seek(link.data!.timeStart!)}><Play className="i" /> Play from {clock(link.data.timeStart)}</button>
          </p>
        )}
      </div>
      {timed && (
        <ol className="transcript" aria-label="Transcript">
          {moments.map((s) => (
            <li key={s.id} id={`seg-${s.id}`} className={[s.id === active?.id ? "now" : "", s.id === cited?.id ? "cited" : ""].join(" ").trim() || undefined}>
              <button onClick={() => seek(s.locator.timeStart!)}>
                <span className="at">{clock(s.locator.timeStart!)}</span>
                <span>{s.text}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
