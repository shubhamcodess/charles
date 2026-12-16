import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Ban, Check, ChevronRight, GitCommitHorizontal, MessageSquareQuote, PencilLine, RefreshCw, Ruler, Undo2, UserRound } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, projectHeader, unwrap } from "../api/client";
import { useCan, useConventions } from "../api/queries";
import { byStrength, conventionState, reposOf, reviewAsk, reviewExample, share, supportLine, type Convention, type ConventionState } from "../lib/conventions";
import { timeAgo } from "../lib/format";
import { Dialog } from "../ui/Dialog";
import { ErrorText } from "../ui/ErrorText";
import { Empty, ErrorState, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { useIds } from "../shell/useScope";
import { fullId, urlId } from "../lib/ids";
import { NotFound } from "./NotFound";

type Verdict = "confirm" | "reject" | "reopen";
interface MineReport { repos: Array<{ repo: string; commits: number; commitRules: number; reviewComments: number; reviewCandidates: number }> }

const DONE: Record<Verdict, string> = {
  confirm: "Confirmed. Agents now see it as one of the project's rules.",
  reject: "Marked as not a rule. It won't be offered again.",
  reopen: "Back with the rules waiting for a person.",
};

/** Confirm, reword, undo or turn down a convention, with the toast that says what it now means. */
function useConventionReview(projectId: string | undefined) {
  const qc = useQueryClient();
  const toast = useToast();
  const [rewording, setRewording] = useState<Convention>();
  const review = useMutation({
    mutationFn: (v: { id: string; verdict: Verdict; rule?: string }) =>
      unwrap<Convention>(api.POST("/api/v1/conventions/{id}/review", { params: { ...projectHeader(projectId!), path: { id: v.id } }, body: { verdict: v.verdict, ...(v.rule ? { rule: v.rule } : {}) } } as never)),
    onSuccess: (_r, v) => {
      qc.invalidateQueries({ queryKey: ["conventions", projectId] });
      toast(DONE[v.verdict]);
      setRewording(undefined);
    },
    onError: (e, v) => { if (!v.rule) toast(e instanceof Error ? e.message : String(e), "bad"); },
  });
  const act = (c: Convention, verdict: Verdict) => review.mutate({ id: c.id, verdict });
  const busyId = review.isPending ? review.variables?.id : undefined;
  const dialog = rewording && (
    <RewordDialog
      c={rewording}
      pending={review.isPending}
      error={review.isError && review.variables?.rule ? review.error : undefined}
      onClose={() => { setRewording(undefined); review.reset(); }}
      onSave={(rule) => review.mutate({ id: rewording.id, verdict: "confirm", rule })}
    />
  );
  return { act, busyId, setRewording, dialog };
}

/** Mined conventions per repository: counted commit rules, and review rules a person confirms (D-072). Each row opens the rule's own page. */
export function ConventionsPage() {
  const { orgId, projectId } = useIds();
  const [params, setParams] = useSearchParams();
  const list = useConventions(projectId);
  const can = useCan(projectId);
  const qc = useQueryClient();
  const toast = useToast();
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const repos = useMemo(() => reposOf(list.data ?? []), [list.data]);
  const repo = repos.includes(params.get("repo") ?? "") ? params.get("repo")! : undefined;
  const shown = (list.data ?? []).filter((c) => !repo || c.repo === repo);
  const groups = useMemo(() => {
    const g: Record<ConventionState, Convention[]> = { waiting: [], rule: [], rejected: [] };
    for (const c of shown) g[conventionState(c)].push(c);
    for (const k of Object.keys(g) as ConventionState[]) g[k].sort(byStrength);
    return g;
  }, [shown]);

  const mine = useMutation({
    mutationFn: () => unwrap<MineReport>(api.POST("/api/v1/conventions/mine", { params: projectHeader(projectId!) } as never)),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["conventions", projectId] });
      const rules = r.repos.reduce((n, x) => n + x.commitRules, 0);
      const asks = r.repos.reduce((n, x) => n + x.reviewCandidates, 0);
      toast(!r.repos.length ? "No repositories with commits or review threads yet"
        : `Mined ${r.repos.length} ${r.repos.length === 1 ? "repository" : "repositories"}: ${rules} commit ${rules === 1 ? "rule" : "rules"} counted, ${asks ? `${asks} review ${asks === 1 ? "rule waits" : "rules wait"} for a person` : "no new review rules"}`);
    },
    onError: (e) => toast(e instanceof Error ? e.message : String(e), "bad"),
  });
  const pickRepo = (r?: string) => {
    const next = new URLSearchParams(params);
    if (r) next.set("repo", r);
    else next.delete("repo");
    setParams(next);
  };
  const rows = (cs: Convention[]) => (
    <div className="tile"><div className="screen"><ul className="list links">{cs.map((c) => <ConventionRow key={c.id} c={c} showRepo={!repo} base={base} />)}</ul></div></div>
  );

  return (
    <div className="page">
      <PageHead
        title="Conventions"
        desc="Rules mined from each repository's commits and pull-request reviews. Commit rules are counted from the history. A rule reviewers keep asking for becomes the project's only once a person confirms it."
        actions={can.write && (
          <button className="btn secondary" disabled={mine.isPending} aria-busy={mine.isPending} onClick={() => mine.mutate()}>
            {mine.isPending ? <span className="spin" /> : <RefreshCw className="i" />} Mine again
          </button>
        )}
      />
      {repos.length > 1 && (
        <div className="seg tabsSeg" role="tablist" aria-label="Repository">
          <button role="tab" aria-selected={!repo} aria-pressed={!repo} onClick={() => pickRepo()}>All repositories<span className="qCount">{list.data?.length}</span></button>
          {repos.map((r) => (
            <button key={r} role="tab" aria-selected={repo === r} aria-pressed={repo === r} onClick={() => pickRepo(r)}>
              {r}<span className="qCount">{list.data?.filter((c) => c.repo === r).length}</span>
            </button>
          ))}
        </div>
      )}
      {list.isPending ? <ListSkeleton rows={4} />
        : list.isError ? <ErrorState error={list.error} onRetry={() => list.refetch()} what="The conventions" />
        : !shown.length ? (
          <Empty icon={<Ruler className="i" />} title="No conventions yet">
            Conventions are mined after a repository or its pull requests sync: a commit rule needs at least ten commits, and a review rule the same ask on three pull requests.
          </Empty>
        ) : (
          <div className="cnvPage">
            {groups.waiting.length > 0 && (
              <Group title="Waiting for a person" count={groups.waiting.length} desc="Reviewers asked for the same thing on several pull requests. Open one to confirm it, in their words or better ones, or to mark it as not a rule.">
                {rows(groups.waiting)}
              </Group>
            )}
            <Group title="The project's rules" count={groups.rule.length} desc="What agents get from the conventions tool: commit rules counted from the history, and review rules a person confirmed.">
              {groups.rule.length ? rows(groups.rule) : <p className="note">No rules yet{groups.waiting.length ? ". Confirm one above to start." : "."}</p>}
            </Group>
            {groups.rejected.length > 0 && (
              <details className="cnvRejected">
                <summary>Not rules <span className="qCount">{groups.rejected.length}</span></summary>
                <p className="note">A person said these aren't rules. Mining keeps them so they aren't offered again.</p>
                {rows(groups.rejected)}
              </details>
            )}
          </div>
        )}
    </div>
  );
}

/** One convention in the list: the rule, where it comes from and how strongly, and its state. */
function ConventionRow({ c, showRepo, base }: { c: Convention; showRepo: boolean; base: string }) {
  const ask = c.kind === "review" ? reviewAsk(c.rule) : undefined;
  return (
    <li>
      <Link className="lrow withIcon" to={`${base}/conventions/${urlId(c.id)}`}>
        <span className="cnvRowIc" aria-hidden>{c.kind === "commit" ? <GitCommitHorizontal className="i" /> : <MessageSquareQuote className="i" />}</span>
        <div className="t">
          <span className="tl">{ask !== undefined ? <>Reviewers ask: {ask}</> : c.rule}</span>
          <small>{[showRepo && c.repo, supportLine(c)].filter(Boolean).join(" · ")}</small>
        </div>
        <span className="rowState"><StatePill c={c} /></span>
        <span className="when">{c.lastSeen ? timeAgo(c.lastSeen) : ""}</span>
        <ChevronRight className="i go" aria-hidden />
      </Link>
    </li>
  );
}

function StatePill({ c }: { c: Convention }) {
  const state = conventionState(c);
  if (state === "rule") return c.kind === "review" ? <Pill tone="ok">Confirmed</Pill> : <Pill plain>Counted</Pill>;
  if (state === "waiting") return <Pill tone="info">Needs a person</Pill>;
  return <Pill plain>Not a rule</Pill>;
}

/** One convention on its own page: the rule, its examples, who reviewed it, and what can be done with it. */
export function ConventionItemPage() {
  const { orgId, projectId, conventionId } = useIds();
  const navigate = useNavigate();
  const list = useConventions(projectId);
  const can = useCan(projectId);
  const r = useConventionReview(projectId);
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const back = <button className="btn quiet sm backBtn" onClick={() => navigate(`${base}/conventions`)}><ArrowLeft className="i" /> Conventions</button>;
  if (list.isPending) return <div className="page">{back}<div className="tile"><ListSkeleton rows={4} /></div></div>;
  if (list.isError) return <div className="page">{back}<div className="tile"><ErrorState error={list.error} what="This convention" onRetry={() => list.refetch()} /></div></div>;
  const id = fullId(conventionId, list.data.map((c) => c.id));
  const c = list.data.find((x) => x.id === id);
  if (!c) return <NotFound />;
  return (
    <div className="page">
      {back}
      <ConventionCard c={c} showRepo busy={r.busyId === c.id} can={can.write} onAct={r.act} onReword={r.setRewording} />
      {r.dialog}
    </div>
  );
}

function Group({ title, count, desc, children }: { title: string; count: number; desc: string; children: React.ReactNode }) {
  return (
    <section className="cnvGroup">
      <div className="secHead">
        <div>
          <h2>{title} <span className="qCount">{count}</span></h2>
          <p>{desc}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

function ConventionCard({ c, showRepo, busy, can, onAct, onReword }: {
  c: Convention; showRepo: boolean; busy: boolean; can: boolean; onAct: (c: Convention, v: Verdict) => void; onReword: (c: Convention) => void;
}) {
  const state = conventionState(c);
  const ask = c.kind === "review" ? reviewAsk(c.rule) : undefined;
  return (
    <article className={`card cnvCard ${state}`}>
      <header className="cnvHead">
        <span className="cnvKind">
          {c.kind === "commit" ? <GitCommitHorizontal className="i" aria-hidden /> : <MessageSquareQuote className="i" aria-hidden />}
          {c.kind === "commit" ? "From commits" : "From reviews"}
          {showRepo && c.repo && <span className="cnvRepo">{c.repo}</span>}
        </span>
        {state === "rule" && c.kind === "review" && <Pill tone="ok">Confirmed</Pill>}
        {state === "rule" && c.kind === "commit" && <Pill plain>Counted</Pill>}
        {state === "waiting" && <Pill tone="info">Needs a person</Pill>}
      </header>
      {ask !== undefined ? (
        <p className="cnvRule"><span className="cnvLead">Reviewers ask</span> <q>{ask}</q></p>
      ) : (
        <p className="cnvRule">{c.rule}</p>
      )}
      <div className="cnvSupport">
        <span>{supportLine(c)}</span>
        {c.kind === "commit" && <span className="cnvBar" aria-hidden><span style={{ width: `${share(c)}%` }} /></span>}
        {c.lastSeen && <span className="note">last {c.kind === "commit" ? "seen" : "asked"} {timeAgo(c.lastSeen)}</span>}
      </div>
      {c.examples.length > 0 && (
        <ul className={`cnvExamples ${c.kind}`} aria-label="Examples">
          {c.examples.map((e, i) => {
            if (c.kind === "commit") return <li key={i}><code>{e}</code></li>;
            const x = reviewExample(e);
            return <li key={i}>{x.pr && <span className="cnvPr">#{x.pr}</span>}{x.reviewer && <b>{x.reviewer}</b>} <span>{x.text}</span></li>;
          })}
        </ul>
      )}
      {c.reviewedBy && c.reviewedAt && state !== "waiting" && (
        <p className="cnvBy"><UserRound className="i" aria-hidden /> {state === "rejected" ? "Marked not a rule" : "Confirmed"} by {c.reviewedBy}, {timeAgo(c.reviewedAt)}{ask === undefined && c.kind === "review" ? ", in their own words" : ""}</p>
      )}
      {can && (
        <footer className="cnvActs">
          {busy && <span className="spin" aria-label="Saving" />}
          {state === "waiting" && (
            <>
              <button className="btn quiet sm" disabled={busy} onClick={() => onAct(c, "reject")}><Ban className="i" /> Not a rule</button>
              <button className="btn secondary sm" disabled={busy} onClick={() => onReword(c)}><PencilLine className="i" /> Reword</button>
              <button className="btn primary sm" disabled={busy} onClick={() => onAct(c, "confirm")}><Check className="i" /> Confirm</button>
            </>
          )}
          {state === "rule" && c.kind === "review" && (
            <>
              <button className="btn quiet sm" disabled={busy} onClick={() => onAct(c, "reopen")}><Undo2 className="i" /> Undo</button>
              <button className="btn secondary sm" disabled={busy} onClick={() => onReword(c)}><PencilLine className="i" /> Reword</button>
            </>
          )}
          {state === "rule" && c.kind === "commit" && (
            <button className="btn quiet sm" disabled={busy} onClick={() => onAct(c, "reject")}><Ban className="i" /> Not a rule</button>
          )}
          {state === "rejected" && <button className="btn quiet sm" disabled={busy} onClick={() => onAct(c, "reopen")}><Undo2 className="i" /> Undo</button>}
        </footer>
      )}
    </article>
  );
}

function RewordDialog({ c, pending, error, onClose, onSave }: { c: Convention; pending: boolean; error?: unknown; onClose: () => void; onSave: (rule: string) => void }) {
  const [text, setText] = useState(reviewAsk(c.rule) ?? c.rule);
  const trimmed = text.trim();
  return (
    <Dialog
      open
      onClose={onClose}
      title={c.confirmed ? "Reword this rule" : "Reword and confirm"}
      onSubmit={() => trimmed && onSave(trimmed)}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={pending || !trimmed} aria-busy={pending}>{pending && <span className="spin" />} {c.confirmed ? "Save" : "Confirm rule"}</button>
        </>
      }
    >
      <p className="note">Write the rule as agents should follow it. {supportLine(c)}, so it stays tied to those reviews.</p>
      <div className="field">
        <label htmlFor="cnvRule">Rule</label>
        <textarea id="cnvRule" className="input area" rows={3} maxLength={300} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        <p className="note cnvCount">{trimmed.length} of 300</p>
      </div>
      {error ? <p className="formErr" role="alert"><ErrorText error={error} /></p> : null}
    </Dialog>
  );
}
