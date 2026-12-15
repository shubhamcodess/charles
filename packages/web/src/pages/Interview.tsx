import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, FileText, Link2, MessageCircleQuestion, MessagesSquare, Mic, Paperclip, Pause, Play, Scale, Send, Square, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { api, authHeader, getToken, AUTH_EVENT, projectHeader, unwrap } from "../api/client";
import { useCan, useChannel, useChannelQuestions, useMediaLink, type ChannelEntry, type ChannelQuestion } from "../api/queries";
import { authorColor, clock, conversation, initials, OUTCOME, recordingName, shortUrl, urlsIn } from "../lib/channel";
import { decisionStatus } from "../lib/decisions";
import { absolute, timeAgo } from "../lib/format";
import { errorText } from "../lib/http";
import { useStored } from "../lib/prefs";
import { ErrorText } from "../ui/ErrorText";
import { Empty, ErrorState, ListSkeleton, PageHead, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";

/** Upload one file to the channel's folder; the post then names it. */
async function uploadFile(projectId: string, file: Blob, name: string): Promise<string> {
  const res = await fetch(`/api/v1/channel/files?filename=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { ...authHeader(getToken()), "x-kg-project": projectId, "content-type": "application/octet-stream" },
    body: file,
  });
  const body = await res.text();
  if (res.status === 401) window.dispatchEvent(new Event(AUTH_EVENT));
  if (!res.ok) throw new Error(errorText(res.status, body));
  return (JSON.parse(body) as { file: string }).file;
}

/** The project's interview channel: the conversation, a box to post in, and the questions it asks. */
export function InterviewPage() {
  const { orgId, projectId } = useParams();
  const base = orgId && projectId ? `/o/${encodeURIComponent(orgId)}/p/${encodeURIComponent(projectId)}` : "";
  const can = useCan(projectId);
  const [author, setAuthor] = useStored("kg.channel.author", "");
  const nameRef = useRef<HTMLInputElement>(null);
  const needName = () => {
    nameRef.current?.focus();
    return "Add your name first, so the entry shows who it came from.";
  };
  return (
    <div className="page chanPage">
      <PageHead
        title="Interview"
        desc="Tell the project what you know: notes, files, links and voice notes. Every entry keeps who posted it, and a post marked as a decision goes on the decisions timeline."
      />
      <div className="chanLayout">
        <section className="chanMain" aria-label="Conversation">
          <Feed projectId={projectId!} base={base} />
          {can.write ? (
            <Composer projectId={projectId!} author={author} setAuthor={setAuthor} nameRef={nameRef} />
          ) : (
            <p className="note chanReadOnly">This key can read the conversation but not post in it. Posting needs a key with write access.</p>
          )}
        </section>
        <Questions projectId={projectId!} author={author} canWrite={can.write} needName={needName} />
      </div>
    </div>
  );
}

// ---- The conversation ----

function Feed({ projectId, base }: { projectId: string; base: string }) {
  const q = useChannel(projectId);
  const end = useRef<HTMLDivElement>(null);
  const entries = conversation(q.data?.pages);
  const newest = entries[entries.length - 1]?.id;
  // Follow new entries as they are posted; the page itself opens at its top, with the questions in view.
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (seen.current && newest && newest !== seen.current) end.current?.scrollIntoView({ block: "end", behavior: "smooth" });
    seen.current = newest;
  }, [newest]);
  if (q.isLoading) return <div className="tile"><ListSkeleton rows={4} /></div>;
  if (q.isError) return <div className="tile"><ErrorState error={q.error} what="The conversation" onRetry={() => q.refetch()} /></div>;
  if (!entries.length) {
    return (
      <div className="tile">
        <Empty icon={<MessagesSquare className="i" />} title="Nothing posted yet">
          Start with what people keep asking you: a decision and why it was made, a file, or a quick voice note.
        </Empty>
      </div>
    );
  }
  return (
    <div className="chanFeed">
      {q.hasNextPage && (
        <button type="button" className="btn quiet sm chanEarlier" disabled={q.isFetchingNextPage} aria-busy={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
          Show earlier entries
        </button>
      )}
      <ol className="chanList">
        {entries.map((e, i) => (
          <EntryView key={e.id} e={e} projectId={projectId} base={base} newDay={i === 0 || entries[i - 1]!.at.slice(0, 10) !== e.at.slice(0, 10)} />
        ))}
      </ol>
      <div ref={end} />
    </div>
  );
}

const dayLabel = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });

function EntryView({ e, projectId, base, newDay }: { e: ChannelEntry; projectId: string; base: string; newDay: boolean }) {
  const st = e.decision ? decisionStatus(e.decision.status) : undefined;
  return (
    <>
      {newDay && <li className="chanDay" aria-hidden><span>{dayLabel(e.at)}</span></li>}
      <li className={`chanEntry k-${e.kind}`}>
        <span className={`avatar g${authorColor(e.author)}`} aria-hidden>{initials(e.author)}</span>
        <div className="chanBody">
          <div className="chanHead">
            <strong>{e.author}</strong>
            <time dateTime={e.at} title={absolute(e.at)}>{timeAgo(e.at)}</time>
            {e.kind === "recording" && <Pill plain>Voice note</Pill>}
            {e.kind === "answer" && <Pill plain>Answer</Pill>}
            {e.decision && st && <Pill tone={st.tone}>Decision · {st.label}</Pill>}
          </div>
          {e.answers && (
            <blockquote className="chanQuoted">
              <span className="chanAsked"><MessageCircleQuestion className="i" aria-hidden /> Asked by the project</span>
              {e.answers.question}
            </blockquote>
          )}
          {e.text && <p className="chanText">{e.text}</p>}
          {e.moments.length > 0 && <Voice e={e} projectId={projectId} base={base} />}
          {e.decision && (
            <div className="chanDecision">
              <Scale className="i" aria-hidden />
              <span>On the decisions timeline{e.decision.scope.length ? " for" : ""}</span>
              {e.decision.scope.map((s) => (
                <Link key={s} className="chip" to={`${base}/decisions?scope=${encodeURIComponent(s)}`}>{s}</Link>
              ))}
              {!e.decision.scope.length && <Link className="btn quiet sm" to={`${base}/decisions`}>Open decisions</Link>}
            </div>
          )}
          {(e.attachments.length > 0 || e.links.length > 0) && (
            <div className="chanRefs">
              {e.attachments.map((a) => (
                <Link key={a.id} className="refChip" to={`${base}/artifacts/${encodeURIComponent(a.id)}`} title={`Open ${a.title}`}>
                  <FileText className="i" aria-hidden /> <span>{a.fileName ?? a.title}</span>
                </Link>
              ))}
              {e.links.map((l) =>
                l.artifactId ? (
                  <Link key={l.url} className="refChip" to={`${base}/artifacts/${encodeURIComponent(l.artifactId)}`} title={l.url}>
                    <Link2 className="i" aria-hidden /> <span>{l.title ?? shortUrl(l.url)}</span>
                  </Link>
                ) : (
                  <a key={l.url} className="refChip" href={l.url} target="_blank" rel="noopener noreferrer" title={l.url}>
                    <Link2 className="i" aria-hidden /> <span>{shortUrl(l.url)}</span> <ArrowUpRight className="i arrow" aria-hidden />
                  </a>
                ),
              )}
            </div>
          )}
        </div>
      </li>
    </>
  );
}

/** A voice note: its player when the recording is kept, and the transcript, each moment a place to play from. */
function Voice({ e, projectId, base }: { e: ChannelEntry; projectId: string; base: string }) {
  const [want, setWant] = useState(false);
  const link = useMediaLink(projectId, want && e.playable ? e.id : undefined);
  const player = useRef<HTMLAudioElement>(null);
  const [now, setNow] = useState(0);
  const [playing, setPlaying] = useState(false);
  const pending = useRef<number | undefined>(undefined);
  const seek = (t: number) => {
    setWant(true);
    const p = player.current;
    if (!p) {
      pending.current = t;
      return;
    }
    p.currentTime = t;
    void p.play().catch(() => {});
  };
  const duration = e.moments[e.moments.length - 1]?.end ?? 0;
  return (
    <div className="voice">
      {e.playable && (
        <div className="voiceBar">
          <button type="button" className="btn secondary sm icon" aria-label={playing ? "Pause the voice note" : "Play the voice note"} onClick={() => (playing ? player.current?.pause() : seek(now))}>
            {playing ? <Pause className="i" /> : <Play className="i" />}
          </button>
          <div className="voiceTrack" aria-hidden><span style={{ width: `${duration ? Math.min(100, (now / duration) * 100) : 0}%` }} /></div>
          <span className="voiceTime">{clock(now)} / {clock(duration)}</span>
          {link.isError && <ErrorText error={link.error} />}
          {link.data && (
            <audio
              ref={player}
              src={link.data.url}
              preload="auto"
              onLoadedMetadata={(ev) => {
                if (pending.current !== undefined) {
                  ev.currentTarget.currentTime = pending.current;
                  pending.current = undefined;
                  void ev.currentTarget.play().catch(() => {});
                }
              }}
              onTimeUpdate={(ev) => setNow(ev.currentTarget.currentTime)}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
            />
          )}
        </div>
      )}
      <ol className="voiceText" aria-label="Transcript">
        {e.moments.map((m) => (
          <li key={m.segmentId} className={playing && now >= m.start && now < m.end ? "on" : undefined}>
            {e.playable ? (
              <button type="button" className="voiceAt" onClick={() => seek(m.start)} aria-label={`Play from ${clock(m.start)}`}>{clock(m.start)}</button>
            ) : (
              <Link className="voiceAt" to={`${base}/artifacts/${encodeURIComponent(e.id)}?seg=${encodeURIComponent(m.segmentId)}`}>{clock(m.start)}</Link>
            )}
            <span>{m.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

// ---- Posting ----

type Rec = { state: "idle" } | { state: "recording"; started: number } | { state: "done"; blob: Blob; url: string; seconds: number; mime: string };

function Composer({ projectId, author, setAuthor, nameRef }: { projectId: string; author: string; setAuthor: (v: string) => void; nameRef: React.RefObject<HTMLInputElement | null> }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [links, setLinks] = useState<string[]>([]);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkText, setLinkText] = useState("");
  const [decision, setDecision] = useState(false);
  const [scope, setScope] = useState("");
  const [rec, setRec] = useState<Rec>({ state: "idle" });
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<unknown>();
  const recorder = useRef<MediaRecorder | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (rec.state !== "recording") return;
    const t = setInterval(() => setTick((x) => x + 1), 500);
    return () => clearInterval(t);
  }, [rec.state]);
  useEffect(() => () => recorder.current?.stream.getTracks().forEach((t) => t.stop()), []);

  const startRecording = async () => {
    setError(undefined);
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("This browser cannot record audio. Upload a recording as a file instead.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      const started = Date.now();
      r.ondataavailable = (ev) => ev.data.size && chunks.push(ev.data);
      r.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const mime = r.mimeType || "audio/webm";
        const blob = new Blob(chunks, { type: mime });
        setRec({ state: "done", blob, url: URL.createObjectURL(blob), seconds: (Date.now() - started) / 1000, mime });
      };
      r.start();
      recorder.current = r;
      setRec({ state: "recording", started });
    } catch {
      setError("The microphone could not be used. Allow it for this page in the browser's site settings, then try again.");
    }
  };
  const stopRecording = () => recorder.current?.state === "recording" && recorder.current.stop();
  const dropRecording = () => {
    if (rec.state === "done") URL.revokeObjectURL(rec.url);
    setRec({ state: "idle" });
  };

  const addLink = () => {
    const v = linkText.trim();
    if (!v) return setLinkOpen(false);
    if (!/^https?:\/\//i.test(v)) return setError("A link starts with http:// or https://.");
    setLinks((l) => (l.includes(v) ? l : [...l, v]));
    setLinkText("");
    setLinkOpen(false);
  };

  const post = useMutation({
    mutationFn: async () => {
      const stored = [];
      for (const f of files) stored.push(await uploadFile(projectId, f, f.name));
      const audio = rec.state === "done" ? await uploadFile(projectId, rec.blob, recordingName(rec.mime)) : undefined;
      const all = [...new Set([...links, ...urlsIn(text)])];
      return unwrap<{ artifactId: string; decision?: { id: string } }>(api.POST("/api/v1/channel/posts", {
        params: projectHeader(projectId),
        body: {
          author: author.trim(),
          ...(text.trim() ? { text: text.trim() } : {}),
          links: all,
          files: stored,
          ...(audio ? { audio } : {}),
          decision: decision && !!text.trim(),
          scope: scope.split(/[,\n]/).map((s) => s.trim()).filter(Boolean),
        },
      } as never));
    },
    onSuccess: (r) => {
      toast(r.decision ? "Posted, and recorded as a decision" : rec.state === "done" ? "Posted; the voice note is transcribed" : "Posted");
      setText("");
      setFiles([]);
      setLinks([]);
      setDecision(false);
      setScope("");
      dropRecording();
      void qc.invalidateQueries({ queryKey: ["channel", projectId] });
      void qc.invalidateQueries({ queryKey: ["channel-questions", projectId] });
      if (r.decision) void qc.invalidateQueries({ queryKey: ["decisions"] });
    },
    onError: (e) => setError(e),
  });

  const empty = !text.trim() && !files.length && !links.length && rec.state !== "done";
  const submit = (ev?: FormEvent) => {
    ev?.preventDefault();
    setError(undefined);
    if (!author.trim()) {
      nameRef.current?.focus();
      return setError("Add your name first, so the entry shows who it came from.");
    }
    if (decision && !text.trim()) return setError("Write the decision as a sentence to record it.");
    if (rec.state === "recording") return setError("Stop the recording before posting.");
    if (!empty) post.mutate();
  };
  const onKey = (ev: KeyboardEvent<HTMLTextAreaElement>) => {
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) submit();
  };
  const busy = post.isPending;
  void tick;

  return (
    <form className="composer" onSubmit={submit} aria-label="Post to the channel">
      <div className="composerWho">
        <label htmlFor="chanAuthor">Posting as</label>
        <input id="chanAuthor" ref={nameRef as React.RefObject<HTMLInputElement>} className="input sm" placeholder="Your name" value={author} onChange={(e) => setAuthor(e.target.value)} autoComplete="name" />
      </div>
      <textarea
        className="input area composerText"
        aria-label="Message"
        placeholder={decision ? "The decision, in one sentence, and why" : "Write a note, a decision or a question; paste links too"}
        value={text}
        rows={3}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
      />
      {(files.length > 0 || links.length > 0 || rec.state === "done") && (
        <div className="composerAdds">
          {files.map((f) => (
            <span key={f.name} className="refChip">
              <FileText className="i" aria-hidden /> <span>{f.name}</span>
              <button type="button" className="chipX" aria-label={`Remove ${f.name}`} onClick={() => setFiles((l) => l.filter((x) => x !== f))}><X className="i" /></button>
            </span>
          ))}
          {links.map((l) => (
            <span key={l} className="refChip">
              <Link2 className="i" aria-hidden /> <span>{shortUrl(l)}</span>
              <button type="button" className="chipX" aria-label={`Remove ${l}`} onClick={() => setLinks((x) => x.filter((y) => y !== l))}><X className="i" /></button>
            </span>
          ))}
          {rec.state === "done" && (
            <span className="recDone">
              <Mic className="i" aria-hidden /> Voice note, {clock(rec.seconds)}
              <audio src={rec.url} controls preload="metadata" aria-label="Listen before posting" />
              <button type="button" className="btn quiet sm icon" aria-label="Discard the voice note" onClick={dropRecording}><Trash2 className="i" /></button>
            </span>
          )}
        </div>
      )}
      {linkOpen && (
        <div className="composerLink">
          <input className="input sm" autoFocus placeholder="https://" aria-label="Link" value={linkText} onChange={(e) => setLinkText(e.target.value)} onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); addLink(); }
            if (e.key === "Escape") setLinkOpen(false);
          }} />
          <button type="button" className="btn secondary sm" onClick={addLink}>Add link</button>
        </div>
      )}
      {decision && (
        <div className="composerScope">
          <label htmlFor="chanScope">Scope</label>
          <input id="chanScope" className="input sm" placeholder="Services, classes or tickets, separated by commas" value={scope} onChange={(e) => setScope(e.target.value)} />
        </div>
      )}
      {error !== undefined && <ErrorText error={error} className="formErr" />}
      <div className="composerBar">
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { setFiles((l) => [...l, ...Array.from(e.target.files ?? [])]); e.target.value = ""; }} />
        <button type="button" className="btn quiet sm icon" aria-label="Attach files" title="Attach files" onClick={() => fileInput.current?.click()}><Paperclip className="i" /></button>
        <button type="button" className="btn quiet sm icon" aria-label="Add a link" title="Add a link" onClick={() => setLinkOpen((o) => !o)}><Link2 className="i" /></button>
        {rec.state === "recording" ? (
          <button type="button" className="btn secondary sm recBtn on" onClick={stopRecording}>
            <span className="recDot" aria-hidden /> {clock((Date.now() - rec.started) / 1000)} <Square className="i" aria-hidden /> Stop
          </button>
        ) : (
          <button type="button" className="btn quiet sm icon" aria-label="Record a voice note" title="Record a voice note; it is transcribed on this machine" disabled={rec.state === "done"} onClick={startRecording}><Mic className="i" /></button>
        )}
        <label className="check composerDecide">
          <input type="checkbox" checked={decision} onChange={(e) => setDecision(e.target.checked)} />
          <span>Record as a decision</span>
        </label>
        <button type="submit" className="btn primary sm composerSend" disabled={empty || busy} aria-busy={busy}>
          <Send className="i" aria-hidden /> {busy ? "Posting" : "Post"}
        </button>
      </div>
    </form>
  );
}

// ---- Questions ----

function Questions({ projectId, author, canWrite, needName }: { projectId: string; author: string; canWrite: boolean; needName: () => string }) {
  const q = useChannelQuestions(projectId);
  // Folded on narrow screens, so the conversation is in view first.
  const [open, setOpen] = useState(() => typeof window === "undefined" || window.innerWidth > 980);
  const [all, setAll] = useState(false);
  const count = q.data?.length ?? 0;
  const shown = all ? q.data ?? [] : (q.data ?? []).slice(0, 4);
  return (
    <aside className="qPanel" aria-label="Questions for the team">
      <button type="button" className="qHead" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <MessageCircleQuestion className="i" aria-hidden />
        <span>Questions for the team</span>
        {q.data && <span className="qCount">{count}</span>}
      </button>
      {open && (
        <div className="qBody">
          <p className="note">Asked by the project where something is written but not confirmed, or talked about but never decided. A confirmed answer goes on the decisions timeline.</p>
          {q.isLoading && <ListSkeleton rows={3} />}
          {q.isError && <ErrorState error={q.error} what="The questions" onRetry={() => q.refetch()} />}
          {q.data && !count && <p className="note qNone">No open questions.</p>}
          {shown.map((x) => <QuestionCard key={x.id} q={x} projectId={projectId} author={author} canWrite={canWrite} needName={needName} />)}
          {count > shown.length && <button type="button" className="btn quiet sm qMore" onClick={() => setAll(true)}>Show {count - shown.length} more</button>}
        </div>
      )}
    </aside>
  );
}

function QuestionCard({ q, projectId, author, canWrite, needName }: { q: ChannelQuestion; projectId: string; author: string; canWrite: boolean; needName: () => string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [text, setText] = useState("");
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<unknown>();
  const answer = useMutation({
    mutationFn: (reply: string) =>
      unwrap<{ outcome: string }>(api.POST("/api/v1/channel/questions/{id}/answer", { params: { ...projectHeader(projectId), path: { id: q.id } }, body: { text: reply, author: author.trim() } } as never)),
    onSuccess: (r) => {
      toast(OUTCOME[r.outcome] ?? "Answered");
      void qc.invalidateQueries({ queryKey: ["channel-questions", projectId] });
      void qc.invalidateQueries({ queryKey: ["channel", projectId] });
      void qc.invalidateQueries({ queryKey: ["decisions"] });
    },
    onError: (e) => setError(e),
  });
  const send = (reply: string) => {
    setError(undefined);
    if (!author.trim()) return setError(needName());
    answer.mutate(reply);
  };
  const gap = q.kind === "gap";
  return (
    <div className="qCard">
      <span className="qKind">{gap ? "Never decided" : "Still in force?"}</span>
      <p>{q.text}</p>
      {canWrite && (gap && !writing ? (
        <div className="qBtns">
          <button type="button" className="btn quiet sm" disabled={answer.isPending} onClick={() => send("skip")}>Skip</button>
          <button type="button" className="btn secondary sm" onClick={() => setWriting(true)}>Answer</button>
        </div>
      ) : gap ? (
        <form className="qAnswer" onSubmit={(e) => { e.preventDefault(); if (text.trim().length >= 8) send(text.trim()); else setError("Answer with the decision in a sentence, or skip."); }}>
          <textarea className="input area" rows={3} autoFocus aria-label="Your answer" placeholder="What was decided, and why" value={text} onChange={(e) => setText(e.target.value)} />
          <div className="qBtns">
            <button type="button" className="btn quiet sm" disabled={answer.isPending} onClick={() => setWriting(false)}>Cancel</button>
            <button type="submit" className="btn primary sm" disabled={answer.isPending} aria-busy={answer.isPending}>Record answer</button>
          </div>
        </form>
      ) : (
        <div className="qBtns">
          <button type="button" className="btn quiet sm" disabled={answer.isPending} onClick={() => send("skip")}>Skip</button>
          <button type="button" className="btn secondary sm" disabled={answer.isPending} onClick={() => send("no")}>No longer</button>
          <button type="button" className="btn primary sm" disabled={answer.isPending} onClick={() => send("yes")}>Yes, still holds</button>
        </div>
      ))}
      {error !== undefined && <ErrorText error={error} className="formErr" />}
    </div>
  );
}
