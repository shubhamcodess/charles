import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, FlaskConical, MessageSquareText, RotateCcw, ThumbsDown, ThumbsUp } from "lucide-react";
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, projectHeader, unwrap } from "../api/client";
import { useCan, useQueryLog, useRank, type LearnReport, type RankWeights } from "../api/queries";
import { timeAgo } from "../lib/format";
import { TOOL, learnSummary, marks, signed, weightRows } from "../lib/verify";
import { Dialog } from "../ui/Dialog";
import { ErrorText } from "../ui/ErrorText";
import { Empty, ErrorState, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { useIds } from "../shell/useScope";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** The weights that order answers, learning them from feedback, and the query log they learn from. */
export function RankingPage() {
  const { projectId } = useIds();
  const can = useCan(projectId);
  const [params, setParams] = useSearchParams();
  // Two pages in one: the weights and learning them, and the query log they learn from.
  const tab = can.admin && params.get("tab") === "log" ? "log" : "weights";
  const pick = (t: "weights" | "log") => {
    const next = new URLSearchParams(params);
    if (t === "log") next.set("tab", "log");
    else next.delete("tab");
    next.delete("offset");
    setParams(next);
  };
  return (
    <div className="page">
      <PageHead
        title="Ranking"
        desc="How answers are ordered. The weights start at hand-set defaults and can be learned from the helpful and unhelpful marks that people and agents leave on results."
      />
      {can.admin && (
        <div className="seg tabsSeg" role="tablist" aria-label="Ranking">
          <button role="tab" aria-selected={tab === "weights"} aria-pressed={tab === "weights"} onClick={() => pick("weights")}>Weights</button>
          <button role="tab" aria-selected={tab === "log"} aria-pressed={tab === "log"} onClick={() => pick("log")}>Query log</button>
        </div>
      )}
      {tab === "log" ? (
        <QueryLog projectId={projectId!} />
      ) : (
        <>
          <InUse projectId={projectId!} admin={can.admin} />
          {can.admin ? <Learn projectId={projectId!} /> : <p className="note sec">Learning weights and the query log need an admin key for this project.</p>}
        </>
      )}
    </div>
  );
}

function Bars({ now, other, labels }: { now: RankWeights; other: RankWeights; labels: [string, string] }) {
  const rows = weightRows(now, other);
  return (
    <div className="wTable" role="table" aria-label="Ranking weights">
      <div className="wRow wHeadRow" role="row">
        <span role="columnheader">Signal</span>
        <span role="columnheader">{labels[0]}</span>
        <span role="columnheader" className="wNum">{labels[1]}</span>
        <span role="columnheader" className="wNum">Change</span>
      </div>
      {rows.map((r) => (
        <div key={r.key} className="wRow" role="row">
          <span role="cell" className="wLabel"><b>{r.label}</b><small>{r.help}</small></span>
          <span role="cell" className="wBars" aria-label={`${r.now.toFixed(3)}, against ${r.other.toFixed(3)}`}>
            <span className="wBar now" style={{ width: `${Math.max(2, r.nowBar * 100)}%` }} />
            <span className="wBar other" style={{ width: `${Math.max(2, r.otherBar * 100)}%` }} />
          </span>
          <span role="cell" className="wNum"><b>{r.now.toFixed(3)}</b><small>{r.other.toFixed(3)}</small></span>
          <span role="cell" className={`wNum wChange ${r.change > 0.0005 ? "up" : r.change < -0.0005 ? "down" : ""}`}>{signed(r.change)}</span>
        </div>
      ))}
    </div>
  );
}

function InUse({ projectId, admin }: { projectId: string; admin: boolean }) {
  const rank = useRank(projectId);
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const reset = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/rank/reset", { params: projectHeader(projectId) } as never)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["rank", projectId] });
      toast("Back to the default weights");
      setConfirm(false);
    },
  });
  return (
    <section className="card sec">
      <div className="secHead">
        <div>
          <h2>Weights in use</h2>
          {rank.data && (
            <p>{rank.data.learned
              ? `Learned on ${day(rank.data.appliedAt!)} from ${rank.data.pairs} marked pairs over ${rank.data.queries} questions.`
              : "The defaults. Nothing has been learned for this project yet."}</p>
          )}
        </div>
        <div className="row tight">
          {rank.data && <Pill tone={rank.data.learned ? "info" : undefined} plain={!rank.data.learned}>{rank.data.learned ? "Learned" : "Defaults"}</Pill>}
          {admin && rank.data?.learned && <button className="btn quiet sm" onClick={() => setConfirm(true)}><RotateCcw className="i" /> Reset to defaults</button>}
        </div>
      </div>
      {rank.isPending ? <ListSkeleton rows={3} /> : rank.isError ? <ErrorState error={rank.error} onRetry={() => rank.refetch()} what="The ranking weights" /> : (
        <Bars now={rank.data.weights} other={rank.data.defaults ?? rank.data.weights} labels={["In use against the default", "Default"]} />
      )}
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title="Go back to the default weights?"
        actions={
          <>
            <button className="btn secondary" onClick={() => setConfirm(false)}>Cancel</button>
            <button className="btn danger" disabled={reset.isPending} aria-busy={reset.isPending} onClick={() => reset.mutate()}>{reset.isPending && <span className="spin" />} Reset</button>
          </>
        }
      >
        <p>Answers are ordered with the hand-set defaults from the next question on. The query log stays, so the weights can be learned again.</p>
        {reset.isError && <p className="formErr" role="alert"><ErrorText error={reset.error} /></p>}
      </Dialog>
    </section>
  );
}

function Learn({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [report, setReport] = useState<LearnReport>();
  const learn = useMutation({
    mutationFn: () => unwrap<LearnReport>(api.POST("/api/v1/rank/learn", { params: projectHeader(projectId) } as never)),
    onSuccess: setReport,
  });
  const apply = useMutation({
    mutationFn: () => unwrap<{ applied: boolean; report: LearnReport }>(api.POST("/api/v1/rank/apply", { params: projectHeader(projectId) } as never)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["rank", projectId] });
      toast("Learned weights applied");
      setReport(undefined);
    },
  });
  return (
    <section className="card sec">
      <div className="secHead">
        <div>
          <h2>Learn from feedback</h2>
          <p>A dry run first: it fits weights to the marks in the query log and tests them on pairs it held back. Nothing changes until you apply.</p>
        </div>
        <button className="btn secondary" disabled={learn.isPending} aria-busy={learn.isPending} onClick={() => learn.mutate()}>
          {learn.isPending ? <span className="spin" /> : <FlaskConical className="i" />} {report ? "Run again" : "Learn (dry run)"}
        </button>
      </div>
      {learn.isError && <p className="formErr" role="alert"><ErrorText error={learn.error} /></p>}
      {report && (
        <div className="learnOut">
          <div className="statGrid learnStats">
            <div className="stat"><div className="k">Held-back pairs ordered right, now</div><div className="n">{Math.round(report.heldOut.before * 100)}%</div></div>
            <div className="stat"><div className="k">With the proposal</div><div className="n">{Math.round(report.heldOut.after * 100)}%</div></div>
            <div className="stat"><div className="k">Learned from</div><div className="n">{report.pairs}</div><div className="d">marked pairs over {report.queries} questions</div></div>
          </div>
          <p className={report.recommended ? "note" : "warnLine"}>{learnSummary(report)}{!report.recommended && report.heldOut.pairs > 0 ? ` Not recommended: ${report.reason}.` : ""}</p>
          {report.heldOut.pairs > 0 && <Bars now={report.proposed} other={report.current} labels={["Proposed against now", "Now"]} />}
          <div className="row learnActs">
            <button className="btn primary" disabled={!report.recommended || apply.isPending} aria-busy={apply.isPending} onClick={() => apply.mutate()}>
              {apply.isPending && <span className="spin" />} Apply these weights
            </button>
            <button className="btn quiet" onClick={() => setReport(undefined)}>Discard</button>
          </div>
          {apply.isError && <p className="formErr" role="alert"><ErrorText error={apply.error} /></p>}
        </div>
      )}
    </section>
  );
}

function QueryLog({ projectId }: { projectId: string }) {
  const [offset, setOffset] = useState(0);
  const log = useQueryLog(projectId, offset);
  return (
    <section className="card sec">
      <div className="secHead">
        <div>
          <h2>Query log</h2>
          <p>Every question asked through ask, search and the code view, newest first, with the marks it received. Ranking learns from these.</p>
        </div>
      </div>
      {log.isPending ? <ListSkeleton rows={5} /> : log.isError ? <ErrorState error={log.error} onRetry={() => log.refetch()} what="The query log" /> : !log.data.items.length ? (
        <Empty icon={<MessageSquareText className="i" />} title="No questions yet">Questions show here once someone asks through the app, the API or an agent.</Empty>
      ) : (
        <>
          <ul className="qlList">
            {log.data.items.map((q) => {
              const n = marks(q);
              return (
                <li key={q.id} className="qlItem">
                  <div className="qlMain">
                    <p className="qlQuery">{q.query}</p>
                    <p className="qlMeta"><span className="chip">{TOOL[q.tool] ?? q.tool}</span> {timeAgo(q.at)} · {n.results} {n.results === 1 ? "result" : "results"}</p>
                  </div>
                  <div className="qlMarks" aria-label={`${n.helpful} helpful, ${n.unhelpful} unhelpful`}>
                    <span className={n.helpful ? "vOk" : "muted"}><ThumbsUp className="i" aria-hidden /> {n.helpful}</span>
                    <span className={n.unhelpful ? "vBad" : "muted"}><ThumbsDown className="i" aria-hidden /> {n.unhelpful}</span>
                  </div>
                </li>
              );
            })}
          </ul>
          {log.data.total > 25 && (
            <div className="pager">
              <span className="note">{offset + 1} to {Math.min(offset + 25, log.data.total)} of {log.data.total}</span>
              <div className="row tight">
                <button className="btn secondary sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}><ChevronLeft className="i" /> Newer</button>
                <button className="btn secondary sm" disabled={offset + 25 >= log.data.total} onClick={() => setOffset(offset + 25)}>Older <ChevronRight className="i" /></button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
