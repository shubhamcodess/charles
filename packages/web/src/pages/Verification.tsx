import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, CircleSlash, GitCommitHorizontal, RefreshCw, ShieldCheck, UserRound, X } from "lucide-react";
import { useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, projectHeader, unwrap } from "../api/client";
import { useCan, useVerification, type CheckedClaim, type CheckedPassage, type VerdictInfo, type VerdictName, type VerificationStateName } from "../api/queries";
import { timeAgo } from "../lib/format";
import { artifactKindLabel } from "../lib/jobs";
import { METHOD, PREDICATE, STATES, VERDICT, claimLine, claimOrder, readableEvidence, shortCommit, verdictNote } from "../lib/verify";
import { AiMark } from "../ui/AiMark";
import { CodeLink } from "../ui/CodeLink";
import { Dialog } from "../ui/Dialog";
import { ErrorText } from "../ui/ErrorText";
import { Empty, ErrorState, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";

const PAGE = 20;

/** What the pages say about the code, checked against the latest scan, a state at a time. */
export function VerificationPage() {
  const { orgId, projectId } = useParams();
  const [params, setParams] = useSearchParams();
  const state = (STATES.find((s) => s.id === params.get("state"))?.id ?? "drifted") as VerificationStateName;
  const offset = Math.max(0, Number(params.get("offset")) || 0);
  const list = useVerification(projectId, state, offset);
  const base = orgId && projectId ? `/o/${encodeURIComponent(orgId)}/p/${encodeURIComponent(projectId)}` : "";
  const [marking, setMarking] = useState<CheckedPassage>();
  const go = (patch: { state?: string; offset?: number }) => {
    const next = new URLSearchParams(params);
    if (patch.state) next.set("state", patch.state);
    if (patch.offset) next.set("offset", String(patch.offset));
    else next.delete("offset");
    setParams(next);
  };
  return (
    <div className="page">
      <PageHead
        title="Verification"
        desc="What the pages say about the code, checked against the latest code scan. A passage is out of date when something it says no longer holds in the code."
      />
      <div className="seg tabsSeg" role="tablist" aria-label="State">
        {STATES.map((s) => (
          <button key={s.id} role="tab" aria-selected={state === s.id} aria-pressed={state === s.id} onClick={() => go({ state: s.id })}>
            {s.label}{list.data && <span className="qCount">{list.data.counts[s.id]}</span>}
          </button>
        ))}
      </div>
      {list.isPending ? <ListSkeleton rows={4} />
        : list.isError ? <ErrorState error={list.error} onRetry={() => list.refetch()} what="The verification list" />
        : !list.data.items.length ? (
          <Empty icon={<ShieldCheck className="i" />} title={offset ? "No more passages" : STATES.find((s) => s.id === state)!.label}>
            {STATES.find((s) => s.id === state)!.empty} Passages are checked when an answer cites them, and on every code scan.
          </Empty>
        ) : (
          <>
            <div className="vList">
              {list.data.items.map((p) => <PassageCard key={p.segmentId} p={p} projectId={projectId!} base={base} onMark={() => setMarking(p)} />)}
            </div>
            {list.data.total > PAGE && (
              <div className="pager">
                <span className="note">{offset + 1} to {Math.min(offset + PAGE, list.data.total)} of {list.data.total}</span>
                <div className="row tight">
                  <button className="btn secondary sm" disabled={offset === 0} onClick={() => go({ offset: Math.max(0, offset - PAGE) })}><ChevronLeft className="i" /> Newer</button>
                  <button className="btn secondary sm" disabled={offset + PAGE >= list.data.total} onClick={() => go({ offset: offset + PAGE })}>Older <ChevronRight className="i" /></button>
                </div>
              </div>
            )}
          </>
        )}
      {marking && <VerdictDialog p={marking} projectId={projectId!} onClose={() => setMarking(undefined)} />}
    </div>
  );
}

function PassageCard({ p, projectId, base, onMark }: { p: CheckedPassage; projectId: string; base: string; onMark: () => void }) {
  const navigate = useNavigate();
  const can = useCan(projectId);
  const qc = useQueryClient();
  const toast = useToast();
  const recheck = useMutation({
    mutationFn: () => unwrap<{ state: string }>(api.POST("/api/v1/verify", { params: projectHeader(projectId), body: { id: p.segmentId } } as never)),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["verification", projectId] });
      toast(r.state === p.state ? "Checked again; nothing changed" : `Checked again: now ${STATES.find((s) => s.id === r.state)?.label.toLowerCase() ?? r.state}`);
    },
    onError: (e) => toast(e instanceof Error ? e.message : String(e), "bad"),
  });
  const state = STATES.find((s) => s.id === p.state);
  const claims = [...p.claims].sort(claimOrder);
  return (
    <article className="card vCard">
      <header className="vHead">
        <div className="vTitle">
          <button className="titleBtn" onClick={() => navigate(`${base}/artifacts/${encodeURIComponent(p.artifactId)}?seg=${encodeURIComponent(p.segmentId)}`, { state: { from: "verification" } })}>
            {p.title || "Untitled"} <ArrowUpRight className="i" aria-hidden />
          </button>
          {p.headingPath.length > 1 && <span className="vPath">{p.headingPath.slice(1).join(" › ")}</span>}
        </div>
        <Pill tone={p.state === "drifted" ? "bad" : p.state === "verified" ? "ok" : undefined}>{state?.label ?? "Not checked"}</Pill>
      </header>
      <p className="vMeta">
        <span>{artifactKindLabel(p.kind)}</span>
        <span>written {timeAgo(p.writtenAt)}</span>
        {p.commit && <span className="vCommit"><GitCommitHorizontal className="i" aria-hidden /> checked at <code>{shortCommit(p.commit)}</code></span>}
      </p>
      <blockquote className="vQuote">{p.text}</blockquote>
      {p.verdict && <PassageVerdict v={p.verdict} />}
      {claims.length > 0 && (
        <ul className="vClaims" aria-label="What it says about the code">
          {claims.map((c) => <ClaimRow key={c.id} c={c} />)}
        </ul>
      )}
      {!claims.length && !p.verdict && <p className="note">It names no code that could be checked.</p>}
      <footer className="vFoot">
        <button className="btn quiet sm" disabled={recheck.isPending} aria-busy={recheck.isPending} onClick={() => recheck.mutate()}>
          {recheck.isPending ? <span className="spin" /> : <RefreshCw className="i" />} Check again
        </button>
        {can.write && <button className="btn secondary sm" onClick={onMark}>Record a verdict</button>}
      </footer>
    </article>
  );
}

function VerdictIcon({ v }: { v?: VerdictName }) {
  if (v === "contradicted") return <X className="i vBad" aria-hidden />;
  if (v === "supported") return <Check className="i vOk" aria-hidden />;
  return <CircleSlash className="i vNone" aria-hidden />;
}

function By({ v }: { v: Pick<VerdictInfo, "method" | "commit"> }) {
  const m = METHOD[v.method];
  return (
    <span className="vBy">
      {m.ai ? <AiMark /> : v.method === "human" ? <UserRound className="i" aria-hidden /> : null}
      {m.label}{v.commit ? <> at <code>{shortCommit(v.commit)}</code></> : null}
    </span>
  );
}

/** The claim in words, with the code it names as links to the code graph and to the code view. */
function ClaimText({ c }: { c: CheckedClaim }) {
  const ref = (key?: string) => (key ? c.code?.find((m) => m.symbolKey === key) : undefined);
  const subject = ref(c.subject);
  if (!subject || (c.predicate === "exists" && c.object)) return <code>{claimLine(c)}</code>;
  if (c.predicate === "exists") return <CodeLink code={subject} />;
  if (c.predicate === "behaviour") return <span className="vClaimParts"><code>what</code> <CodeLink code={subject} /> <code>does</code></span>;
  const object = ref(c.object);
  return (
    <span className="vClaimParts">
      <CodeLink code={subject} /> <code>{(PREDICATE[c.predicate] ?? c.predicate).toLowerCase()}</code>{" "}
      {object ? <CodeLink code={object} /> : c.object ? <code>{c.object}</code> : null}
    </span>
  );
}

function ClaimRow({ c }: { c: CheckedClaim }) {
  const verdict = VERDICT[c.verdict ?? "insufficient"]!;
  return (
    <li className={`vClaim ${c.verdict ?? "insufficient"}`}>
      <VerdictIcon v={c.verdict} />
      <div className="vClaimBody">
        <p className="vClaimText"><span className="chip">{PREDICATE[c.predicate] ?? c.predicate}</span> <ClaimText c={c} /></p>
        <p className="vEvidence">
          <span className={verdict.tone === "bad" ? "vBad" : undefined}>{c.verdict ? verdict.label : "Not checked yet"}</span>
          {c.evidence && (c.method === "human" || c.method === "agent" ? verdictNote(c.evidence) && <>: {verdictNote(c.evidence)}</> : <>: {readableEvidence(c.evidence)}</>)}
          {c.method && <> · <By v={{ method: c.method, ...(c.commit ? { commit: c.commit } : {}) }} /></>}
        </p>
      </div>
    </li>
  );
}

function PassageVerdict({ v }: { v: VerdictInfo }) {
  const note = verdictNote(v.evidence);
  return (
    <div className="vVerdict">
      <VerdictIcon v={v.verdict} />
      <p>
        <b>{VERDICT[v.verdict]?.label ?? v.verdict}</b> for the whole passage · <By v={v} /> · {timeAgo(v.at)}
        {note && <span className="vNote">{note}</span>}
      </p>
    </div>
  );
}

function VerdictDialog({ p, projectId, onClose }: { p: CheckedPassage; projectId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [target, setTarget] = useState(p.segmentId);
  const [verdict, setVerdict] = useState<VerdictName>(p.state === "drifted" ? "supported" : "contradicted");
  const [note, setNote] = useState("");
  const m = useMutation({
    mutationFn: () => unwrap(api.POST("/api/v1/verdicts", { params: projectHeader(projectId), body: { id: target, verdict, by: "human", ...(note.trim() ? { evidence: note.trim() } : {}) } } as never)),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["verification", projectId] });
      toast("Verdict recorded");
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title="Record a verdict"
      onSubmit={() => m.mutate()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={m.isPending} aria-busy={m.isPending}>{m.isPending && <span className="spin" />} Record verdict</button>
        </>
      }
    >
      <p className="note">A person's verdict on the whole passage holds until the code changes again. On one claim, it joins the code check.</p>
      <div className="field">
        <label htmlFor="vTarget">About</label>
        <select id="vTarget" className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value={p.segmentId}>The whole passage</option>
          {p.claims.map((c) => <option key={c.id} value={c.id}>{`${PREDICATE[c.predicate] ?? c.predicate}: ${claimLine(c)}`}</option>)}
        </select>
      </div>
      <fieldset className="field">
        <legend className="fieldLabel">Verdict</legend>
        <div className="seg" role="radiogroup" aria-label="Verdict">
          {(["supported", "contradicted", "insufficient"] as const).map((v) => (
            <button key={v} type="button" role="radio" aria-checked={verdict === v} aria-pressed={verdict === v} onClick={() => setVerdict(v)}>
              {v === "supported" ? "Still holds" : v === "contradicted" ? "No longer holds" : "Can't tell"}
            </button>
          ))}
        </div>
      </fieldset>
      <div className="field">
        <label htmlFor="vNote">Note <span className="optional">optional</span></label>
        <textarea id="vNote" className="input area" rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Checked with the payments team; the old topic is an alias." />
      </div>
      {m.isError && <p className="formErr" role="alert"><ErrorText error={m.error} /></p>}
    </Dialog>
  );
}
