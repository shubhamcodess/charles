import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowLeft, CheckCircle2, DatabaseZap, FileText, FolderOpen, GitBranch, Github, KeyRound, LogIn, MessagesSquare,
  ChevronRight, Plus, RefreshCw, Upload, XCircle, type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, AUTH_EVENT, authHeader, getToken, projectHeader, unwrap } from "../api/client";
import { useCan, useIngestStatus, useServerInfo, useSources, type SignInState } from "../api/queries";
import { useSession } from "../api/session";
import { absolute, fmt, timeAgo } from "../lib/format";
import { errorText } from "../lib/http";
import {
  buildRoot, buildSecret, fieldsFor, guessDeployment, KINDS, missing, nextStep, partialText, routeChoices, routeHelp, routeLabel, supportsInventoryInterval,
  SCHEDULE_PRESETS, scheduleLabel, secretChoices, uploadAccept, isSchedule,
  type AccessRoute, type SecretChoice, type SecretInput, type SourceKind, type SourceRecord,
} from "../lib/sources";
import { ConfirmDelete, Dialog } from "../ui/Dialog";
import { Empty, ErrorState, ExternalLink, ListSkeleton, PageHead, PageLink, Pill } from "../ui/States";
import { useToast } from "../ui/Toast";
import { RowMenu } from "./Organizations";
import { RepoPicker } from "./RepoPicker";
import { ErrorText } from "../ui/ErrorText";
import { Select } from "../ui/Select";
import { useIds } from "../shell/useScope";
import { urlId } from "../lib/ids";

export const SOURCE_ICONS: Record<SourceKind, LucideIcon> = {
  git: GitBranch, github: Github, confluence: FileText, jira: FileText, folder: FolderOpen, upload: Upload, channel: MessagesSquare,
};

type Dialogs =
  | { type: "add" }
  | { type: "signin"; source: SourceRecord }
  | { type: "upload"; source: SourceRecord }
  | { type: "route"; source: SourceRecord; tokenOnly?: boolean }
  | { type: "edit"; source: SourceRecord }
  | { type: "remove"; source: SourceRecord };

/** The project's sources: add each kind, pick the Atlassian route, sign in or upload, sync, switch and remove. */
export function SourcesPage() {
  const { projectId, orgId } = useIds();
  const session = useSession();
  const can = useCan(projectId);
  const sources = useSources(projectId);
  const status = useIngestStatus(projectId);
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<Dialogs>();

  // When a sync ends, the list (last sync, counts, errors) is read again.
  const running = new Map<string, string>();
  for (const j of status.data?.jobs ?? []) {
    if (!j.sourceId || (j.state !== "queued" && j.state !== "running")) continue;
    // A sync says the most; other work on the source (embedding, media) shows when no sync is open.
    if (j.kind === "sync-source" || !running.has(j.sourceId)) running.set(j.sourceId, j.kind === "sync-source" ? j.state : "processing");
  }
  const runKey = [...running.keys()].sort().join(",");
  const prevRun = useRef(runKey);
  useEffect(() => {
    if (prevRun.current !== runKey) qc.invalidateQueries({ queryKey: ["sources", projectId] });
    prevRun.current = runKey;
  }, [runKey, projectId, qc]);

  const sync = useMutation({
    mutationFn: ({ source, full }: { source: SourceRecord; full: boolean }) =>
      unwrap<{ queued: boolean; jobId?: string; reason?: string }>(
        api.POST("/api/v1/sources/{id}/sync", { params: { ...projectHeader(projectId!), path: { id: source.id }, query: { full: full ? "true" : "false" } } } as never),
      ),
    onSuccess: (r, { source, full }) => {
      qc.invalidateQueries({ queryKey: ["status", projectId] });
      qc.invalidateQueries({ queryKey: ["jobs", projectId] });
      toast(r.queued ? `${full ? "Full resync" : "Sync"} of ${source.name} queued` : `${source.name}: ${r.reason ?? "not queued"}`);
    },
    onError: (e, { source }) => toast(`${source.name}: ${(e as Error).message}`, "bad"),
  });

  const list = sources.data ?? [];
  const failing = list.filter((s) => s.lastError).length;
  return (
    <div className="page">
      <PageHead
        title="Sources"
        desc="Where this project's knowledge comes from. Each source is read on its schedule or when you sync it; removing one removes what was read from it."
        actions={can.admin && <button className="btn primary" onClick={() => setOpen({ type: "add" })}><Plus className="i" /> Add source</button>}
      />
      <div className="tile">
        <div className="listHead">
          <h2>{list.length === 1 ? "1 source" : `${list.length} sources`}{failing > 0 && <Pill tone="bad">{failing} failing</Pill>}</h2>
          {orgId && projectId && <PageLink to={`/o/${urlId(orgId)}/p/${urlId(projectId)}/jobs`}>Jobs</PageLink>}
        </div>
        <div className="screen">
          {sources.isLoading ? (
            <ListSkeleton rows={3} />
          ) : sources.isError ? (
            <ErrorState error={sources.error} what="Sources" onRetry={() => sources.refetch()} />
          ) : list.length === 0 ? (
            <Empty
              icon={<DatabaseZap className="i" />}
              title="No sources yet"
              action={can.admin && <button className="btn secondary sm" onClick={() => setOpen({ type: "add" })}><Plus className="i" /> Add source</button>}
            >
              Add a repository, a Confluence space, a Jira project or some documents, and the project starts learning from them.
            </Empty>
          ) : (
            <ul className="srcList">
              {list.map((s) => (
                <SourceRow
                  key={s.id}
                  s={s}
                  state={running.get(s.id)}
                  can={can}
                  syncing={sync.isPending && sync.variables?.source.id === s.id}
                  base={orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : ""}
                  onSync={(full) => sync.mutate({ source: s, full })}
                  onOpen={(type) => setOpen(type === "token" ? { type: "route", source: s, tokenOnly: true } : { type, source: s })}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
      {session.kind === "key" && !can.admin && <p className="note" style={{ marginTop: 12 }}>Adding, switching and removing sources needs a key with the admin scope.</p>}
      {projectId && (
        <>
          <AddSource
            projectId={projectId}
            open={open?.type === "add"}
            onClose={() => setOpen(undefined)}
            onAdded={(s, then) => {
              if (then === "signin") setOpen({ type: "signin", source: s });
              else if (then === "upload") setOpen({ type: "upload", source: s });
              else {
                setOpen(undefined);
                if (then === "sync") sync.mutate({ source: s, full: false });
              }
            }}
          />
          {open?.type === "signin" && <SignIn projectId={projectId} source={open.source} onClose={() => setOpen(undefined)} onSync={() => { sync.mutate({ source: open.source, full: false }); setOpen(undefined); }} />}
          {open?.type === "edit" && <EditSource projectId={projectId} source={open.source} onClose={() => setOpen(undefined)} />}
          {open?.type === "upload" && <UploadExport projectId={projectId} source={open.source} onClose={() => setOpen(undefined)} />}
          {open?.type === "route" && (
            <SwitchRoute
              projectId={projectId}
              source={open.source}
              tokenOnly={!!open.tokenOnly}
              onClose={() => setOpen(undefined)}
              onSwitched={(s) => {
                const step = nextStep(s);
                setOpen(step === "sign-in" ? { type: "signin", source: s } : step === "upload" ? { type: "upload", source: s } : undefined);
              }}
            />
          )}
          <RemoveSource projectId={projectId} source={open?.type === "remove" ? open.source : undefined} onClose={() => setOpen(undefined)} />
        </>
      )}
    </div>
  );
}

function SourceRow({ s, state, can, syncing, onSync, onOpen, base }: {
  s: SourceRecord;
  base: string;
  state?: string;
  can: { admin: boolean; write: boolean };
  syncing: boolean;
  onSync: (full: boolean) => void;
  onOpen: (type: "signin" | "upload" | "route" | "remove" | "token" | "edit") => void;
}) {
  const Icon = SOURCE_ICONS[s.kind] ?? DatabaseZap;
  const navigate = useNavigate();
  const detail = `${base}/sources/${urlId(s.id)}`;
  const step = nextStep(s);
  const partial = s.partialFields ?? [];
  const routes = routeChoices(s.kind, true);
  const busy = state === "running" || state === "queued" || syncing;
  const pill = state ? (
    <Pill tone="info">{state === "running" ? "Syncing" : state === "queued" ? "Sync queued" : "Processing"}</Pill>
  ) : step === "sign-in" ? (
    <Pill tone="warn">Needs sign-in</Pill>
  ) : step === "upload" ? (
    <Pill tone="warn">Needs an upload</Pill>
  ) : s.lastError ? (
    <Pill tone="bad">Failed</Pill>
  ) : s.lastSyncAt ? (
    <Pill tone="ok">Synced</Pill>
  ) : (
    <Pill>Not synced</Pill>
  );
  return (
    <li>
      <span className="srcKind" aria-hidden><Icon /></span>
      <div className="srcMain">
        <div className="srcTitle"><button className="titleBtn" onClick={() => navigate(detail)}>{s.name}<ChevronRight className="i" aria-hidden /></button>{pill}</div>
        <small>{KINDS.find((k) => k.kind === s.kind)?.label ?? s.kind} · {routeLabel(s.kind, s.route)} · {scheduleLabel(s.schedule)}{s.hasCredential && s.route === "rest-token" ? " · token stored" : ""}</small>
        {partial.length > 0 && (
          <span className="partialLine"><AlertTriangle className="i" /> This route does not read {partialText(partial)}, so what it brings in counts for a little less in answers.</span>
        )}
        {s.lastError && <span className="errLine"><ErrorText error={s.lastError} /></span>}
      </div>
      <div className="srcNums">
        {s.counts && s.counts.artifacts > 0 ? (
          <button className="numBtn" onClick={() => navigate(`${base}/artifacts?source=${urlId(s.id)}`)} aria-label={`${fmt(s.counts.artifacts)} items from ${s.name}, open the list`}>
            <b>{fmt(s.counts.artifacts)}</b> {s.counts.artifacts === 1 ? "item" : "items"} · {fmt(s.counts.segments)} {s.counts.segments === 1 ? "passage" : "passages"}
          </button>
        ) : s.counts ? <span><b>{fmt(s.counts.artifacts)}</b> {s.counts.artifacts === 1 ? "item" : "items"} · {fmt(s.counts.segments)} {s.counts.segments === 1 ? "passage" : "passages"}</span> : null}
        <small title={absolute(s.lastSyncAt)}>{s.lastSyncAt ? `synced ${timeAgo(s.lastSyncAt)}` : "never synced"}</small>
      </div>
      <div className="row tight srcActs">
        {step === "sign-in" && can.admin ? (
          <button className="btn secondary sm" onClick={() => onOpen("signin")}><LogIn className="i" /> Sign in</button>
        ) : step === "upload" && can.write ? (
          <button className="btn secondary sm" onClick={() => onOpen("upload")}><Upload className="i" /> Upload</button>
        ) : s.kind !== "channel" && can.write ? (
          <button className="btn secondary sm" disabled={busy} aria-busy={busy} onClick={() => onSync(false)}>
            {busy ? <span className="spin" /> : <RefreshCw className="i" />} Sync now
          </button>
        ) : null}
        {(can.write || can.admin) && (
          <RowMenu label={`Actions for ${s.name}`}>
            <DropdownMenu.Item className="opt" onSelect={() => navigate(detail)}>Status and history<span className="sub">counts, syncs, media</span></DropdownMenu.Item>
            {can.write && s.kind !== "channel" && !step && <DropdownMenu.Item className="opt" disabled={busy} onSelect={() => onSync(true)}>Full resync<span className="sub">from the start</span></DropdownMenu.Item>}
            {can.write && s.route === "export-upload" && !step && <DropdownMenu.Item className="opt" onSelect={() => onOpen("upload")}>Upload {s.kind === "upload" && !s.root.product ? "more files" : "a new export"}</DropdownMenu.Item>}
            {can.admin && s.route === "mcp-oauth" && !step && <DropdownMenu.Item className="opt" onSelect={() => onOpen("signin")}>Sign in again</DropdownMenu.Item>}
            {can.admin && s.kind !== "channel" && <DropdownMenu.Item className="opt" onSelect={() => onOpen("edit")}>Edit source<span className="sub">name, address, scope, schedule</span></DropdownMenu.Item>}
            {can.admin && s.route === "rest-token" && <DropdownMenu.Item className="opt" onSelect={() => onOpen("token")}>Replace token</DropdownMenu.Item>}
            {can.admin && routes.length > 1 && <DropdownMenu.Item className="opt" onSelect={() => onOpen("route")}>Switch route<span className="sub">keeps what it read</span></DropdownMenu.Item>}
            {can.admin && (
              <>
                <DropdownMenu.Separator className="menuSep" />
                <DropdownMenu.Item className="opt bad" onSelect={() => onOpen("remove")}>Remove source</DropdownMenu.Item>
              </>
            )}
          </RowMenu>
        )}
      </div>
    </li>
  );
}

// ---- adding a source ------------------------------------------------------------------------------

type Then = "signin" | "upload" | "sync" | "none";

/** The token fields for a route. A stored token is never shown back; the fields always start empty. */
function SecretFields({ choices, choice, setChoice, input, setInput, optional, replacing }: {
  choices: SecretChoice[];
  choice?: SecretChoice;
  setChoice: (c: SecretChoice) => void;
  input: SecretInput;
  setInput: (i: SecretInput) => void;
  optional?: boolean;
  replacing?: boolean;
}) {
  if (!choice) return null;
  const atlassian = choice === "atlassian-cloud" || choice === "atlassian-dc";
  return (
    <div className="secretBox">
      {atlassian && (
        <div className="field">
          <span className="fieldLabel">Where Atlassian runs</span>
          <div className="seg" role="group" aria-label="Where Atlassian runs">
            {choices.map((c) => (
              <button type="button" key={c} aria-pressed={choice === c} onClick={() => setChoice(c)}>{c === "atlassian-cloud" ? "Cloud" : "Data Center"}</button>
            ))}
          </div>
        </div>
      )}
      {choice === "atlassian-cloud" && (
        <div className="field">
          <label htmlFor="secEmail">Account email</label>
          <input id="secEmail" className="input" type="email" autoComplete="off" value={input.email ?? ""} onChange={(e) => setInput({ ...input, email: e.target.value })} placeholder="you@acme.com" />
        </div>
      )}
      <div className="field">
        <label htmlFor="secToken">
          {choice === "atlassian-cloud" ? "API token" : choice === "atlassian-dc" ? "Personal access token" : choice === "github-pat" ? "Fine-grained personal access token" : "Access token"}
          {optional && <span className="optional">optional</span>}
        </label>
        <input id="secToken" className="input mono" type="password" autoComplete="new-password" spellCheck={false} value={input.token ?? ""} onChange={(e) => setInput({ ...input, token: e.target.value })} />
        <span className="help">
          {choice === "github-pat"
            ? "Read-only access to Contents, Pull requests and Metadata on the repositories you choose; nothing else."
            : choice === "atlassian-cloud"
              ? "Made at id.atlassian.com under Security, API tokens. A read-only account is enough."
              : choice === "atlassian-dc"
                ? "Made in your Atlassian profile under Personal access tokens. Read access is enough."
                : "Only for a private repository over https, or to choose one from a list. Leave empty for a public one."}
          {" "}{replacing ? "The old token is deleted when you save." : "It is stored encrypted and never shown again."}
        </span>
      </div>
    </div>
  );
}

function AddSource({ projectId, open, onClose, onAdded }: { projectId: string; open: boolean; onClose: () => void; onAdded: (s: SourceRecord, then: Then) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const server = useServerInfo();
  const session = useSession();
  // Only the operator of a local server may name this machine's disk.
  const localPaths = session.kind === "operator" && server.data?.localPaths === true;
  const [kind, setKind] = useState<SourceKind>();
  const [route, setRoute] = useState<AccessRoute>();
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [schedule, setSchedule] = useState("manual");
  const [custom, setCustom] = useState("");
  const [choice, setChoice] = useState<SecretChoice>();
  const [secret, setSecret] = useState<SecretInput>({});
  const [syncAfter, setSyncAfter] = useState(true);
  const [tried, setTried] = useState(false);

  const pickRoute = (k: SourceKind, r: AccessRoute) => {
    setRoute(r);
    const init: Record<string, string> = {};
    for (const f of fieldsFor(k, r)) if (f.initial) init[f.key] = f.initial;
    setValues((v) => ({ ...init, ...Object.fromEntries(Object.entries(v).filter(([key]) => fieldsFor(k, r).some((f) => f.key === key))) }));
    const c = secretChoices(k, r);
    setChoice(c.length > 1 ? guessDeployment(values.baseUrl ?? "") : c[0]);
  };
  const pickKind = (k: SourceKind) => {
    setKind(k);
    setName("");
    setValues({});
    setTried(false);
    const routes = routeChoices(k, localPaths);
    if (routes[0]) pickRoute(k, routes[0]);
  };
  const reset = () => {
    m.reset();
    setKind(undefined);
    setRoute(undefined);
    setName("");
    setValues({});
    setSchedule("manual");
    setCustom("");
    setChoice(undefined);
    setSecret({});
    setSyncAfter(true);
    setTried(false);
  };
  const close = () => {
    reset();
    onClose();
  };

  const effectiveSchedule = schedule === "custom" ? custom.trim() : schedule;
  const gaps = kind && route ? missing(kind, route, values, { choice, input: secret }) : [];
  if (!name.trim()) gaps.unshift("a name");
  if (schedule === "custom" && !isSchedule(effectiveSchedule)) gaps.push('a schedule like "every 30m", "every 2h" or "every 1d"');

  const m = useMutation({
    mutationFn: () =>
      unwrap<SourceRecord>(
        api.POST("/api/v1/sources", {
          params: projectHeader(projectId),
          body: {
            kind: kind!,
            name: name.trim(),
            route: route!,
            root: buildRoot(kind!, route!, values),
            ...(kind === "channel" ? {} : { schedule: effectiveSchedule }),
            ...(buildSecret(choice, secret) ? { secret: buildSecret(choice, secret) } : {}),
          },
        } as never),
      ),
    onSuccess: (s) => {
      qc.invalidateQueries({ queryKey: ["sources", projectId] });
      qc.invalidateQueries({ queryKey: ["overview", projectId] });
      qc.invalidateQueries({ queryKey: ["credentials", projectId] });
      toast(`Added ${s.name}`);
      const step = nextStep(s);
      const then: Then = step === "sign-in" ? "signin" : step === "upload" ? "upload" : s.kind !== "channel" && syncAfter ? "sync" : "none";
      reset();
      onAdded(s, then);
    },
  });

  const submit = () => {
    setTried(true);
    if (gaps.length === 0 && !m.isPending) m.mutate();
  };

  if (!kind || !route)
    return (
      <Dialog open={open} onClose={close} title="Add a source" wide>
        <p className="note" style={{ marginTop: 0 }}>What should the project learn from?</p>
        <div className="kindGrid">
          {KINDS.map((k) => {
            const Icon = SOURCE_ICONS[k.kind];
            const usable = routeChoices(k.kind, localPaths).length > 0;
            return (
              <button key={k.kind} type="button" className="kindPick" disabled={!usable} onClick={() => pickKind(k.kind)}>
                <span className="srcKind" aria-hidden><Icon /></span>
                <span><b>{k.label}</b><small>{usable ? k.summary : "Reads a folder on the server's own disk; only the operator of a local server can add one."}</small></span>
              </button>
            );
          })}
        </div>
      </Dialog>
    );

  const routes = routeChoices(kind, localPaths);
  const fields = fieldsFor(kind, route).filter(field => field.key === "liveRead" ? values.scopeMode === "single" :
    field.key !== "inventoryIntervalMinutes" || supportsInventoryInterval(values));
  const choices = secretChoices(kind, route);
  const label = KINDS.find((k) => k.kind === kind)?.label ?? kind;
  // GitHub, and a git repository read over https, can be chosen from what the token reaches.
  const pickerKind = kind === "github" ? "github" : kind === "git" && route !== "local" ? "git" : undefined;
  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Add ${label === "Interview channel" ? "the interview channel" : `${/^[AEIOU]/.test(label) ? "an" : "a"} ${label} source`}`}
      wide
      onSubmit={submit}
      actions={
        <>
          <button type="button" className="btn quiet" onClick={() => { setKind(undefined); setRoute(undefined); }}><ArrowLeft className="i" /> Back</button>
          <span className="grow" />
          <button type="button" className="btn secondary" onClick={close}>Cancel</button>
          <button type="submit" className="btn primary" disabled={m.isPending} aria-busy={m.isPending}>
            {m.isPending && <span className="spin" />} {route === "mcp-oauth" ? "Add and sign in" : route === "export-upload" ? "Add and upload" : "Add source"}
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="srcName">Name</label>
        <input id="srcName" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholderName(kind)} autoFocus maxLength={120} />
      </div>
      {routes.length > 1 && (
        <fieldset className="field checks">
          <legend>How to read it</legend>
          {routes.map((r) => (
            <label key={r} className="check">
              <input type="radio" name="route" checked={route === r} onChange={() => pickRoute(kind, r)} />
              <span><b>{routeLabel(kind, r)}</b><small>{routeHelp(kind, r)}</small></span>
            </label>
          ))}
        </fieldset>
      )}
      {routes.length === 1 && <p className="note" style={{ margin: 0 }}>{routeHelp(kind, route)}</p>}
      {pickerKind && <SecretFields choices={choices} choice={choice} setChoice={setChoice} input={secret} setInput={setSecret} optional={choice === "git-token"} />}
      {pickerKind && <RepoPicker projectId={projectId} kind={pickerKind} token={secret.token} apiUrl={values.apiUrl} values={values} setValues={setValues} />}
      {fields.length > 0 && (
        <div className="fieldGrid">
          {fields.map((f) => (
            <div key={f.key} className={`field${f.key === "cql" || f.key === "jql" || f.key === "url" || f.key === "mcpUrl" || f.key === "path" || f.options ? " span2" : ""}`}>
              <label htmlFor={`root-${f.key}`}>{f.label}{!f.required && !f.options && <span className="optional">optional</span>}</label>
              {f.options ? (
                <Select id={`root-${f.key}`} value={values[f.key] ?? ""} onChange={(v) => setValues({ ...values, [f.key]: v })}
                  options={f.options.map((o) => ({ value: o.value, label: o.label }))} />
              ) : (
                <input
                  id={`root-${f.key}`}
                  className={f.mono ? "input mono" : "input"}
                  value={values[f.key] ?? ""}
                  onChange={(e) => {
                    const next = { ...values, [f.key]: e.target.value };
                    setValues(next);
                    if (f.key === "baseUrl" && choices.length > 1 && !secret.token) setChoice(guessDeployment(e.target.value));
                  }}
                  placeholder={f.placeholder}
                  spellCheck={false}
                  autoComplete="off"
                />
              )}
              {f.help && <span className="help">{f.help}</span>}
            </div>
          ))}
        </div>
      )}
      {!pickerKind && <SecretFields choices={choices} choice={choice} setChoice={setChoice} input={secret} setInput={setSecret} optional={choice === "git-token"} />}
      {kind !== "channel" && (
        <div className="fieldGrid">
          <div className="field">
            <label htmlFor="srcSchedule">Sync</label>
            <Select id="srcSchedule" value={schedule} onChange={setSchedule}
              options={[...SCHEDULE_PRESETS.map((p) => ({ value: p.value, label: p.label })), { value: "custom", label: "Another interval…" }]} />
          </div>
          {schedule === "custom" && (
            <div className="field">
              <label htmlFor="srcCustom">Interval</label>
              <input id="srcCustom" className="input mono" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="every 30m" />
              <span className="help">every, a number, then m, h or d.</span>
            </div>
          )}
        </div>
      )}
      {kind !== "channel" && route !== "mcp-oauth" && route !== "export-upload" && (
        <label className="check" style={{ padding: "4px 0" }}>
          <input type="checkbox" checked={syncAfter} onChange={(e) => setSyncAfter(e.target.checked)} />
          <span><b>Sync it now</b><small>Start reading as soon as it is added.</small></span>
        </label>
      )}
      {tried && gaps.length > 0 && <p className="formErr" role="alert">Still needed: {gaps.join(", ")}.</p>}
      {m.isError && <p className="formErr" role="alert">{(m.error as Error).message}</p>}
    </Dialog>
  );
}

function placeholderName(kind: SourceKind): string {
  return { git: "shop-api history", github: "shop pull requests", confluence: "Engineering wiki", jira: "Payments issues", folder: "Runbooks", upload: "Design documents", channel: "Interview channel" }[kind];
}

// ---- sign-in, upload, route switch, remove -------------------------------------------------------

/** Only an http or https address becomes a link; anything else from the server is shown as text. */
const safeHref = (u?: string) => {
  try {
    const p = u ? new URL(u).protocol : "";
    return p === "https:" || p === "http:" ? u : undefined;
  } catch {
    return undefined;
  }
};

function SignIn({ projectId, source, onClose, onSync }: { projectId: string; source: SourceRecord; onClose: () => void; onSync: () => void }) {
  const qc = useQueryClient();
  const [state, setState] = useState<SignInState>();
  const [error, setError] = useState<string>();
  const start = useMutation({
    mutationFn: () => unwrap<SignInState>(api.POST("/api/v1/sources/{id}/signin", { params: { ...projectHeader(projectId), path: { id: source.id } } } as never)),
    onSuccess: (r) => { setError(undefined); setState(r); },
    onError: (e) => setError((e as Error).message),
  });
  // Starts once when the dialog opens.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start.mutate();
  }, [start]);
  // While the sign-in page is open elsewhere, ask every two seconds how it went.
  useEffect(() => {
    if (state?.state !== "pending") return;
    const t = setInterval(async () => {
      try {
        const r = await unwrap<SignInState>(api.GET("/api/v1/sources/{id}/signin", { params: { ...projectHeader(projectId), path: { id: source.id } } } as never));
        if (r.state !== "pending") {
          setState(r);
          qc.invalidateQueries({ queryKey: ["sources", projectId] });
          qc.invalidateQueries({ queryKey: ["credentials", projectId] });
        }
      } catch {
        // A missed poll is tried again on the next tick.
      }
    }, 2000);
    return () => clearInterval(t);
  }, [state?.state, projectId, source.id, qc]);
  const href = state?.state === "pending" ? safeHref(state.authorizationUrl) : undefined;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Sign in for ${source.name}`}
      actions={
        state?.state === "signed-in" ? (
          <>
            <button type="button" className="btn secondary" onClick={onClose}>Close</button>
            <button type="button" className="btn primary" onClick={onSync}><RefreshCw className="i" /> Sync now</button>
          </>
        ) : (
          <button type="button" className="btn secondary" onClick={onClose}>{state?.state === "pending" ? "Finish later" : "Close"}</button>
        )
      }
    >
      {start.isPending && <p className="note row"><span className="spin" /> Asking the MCP server how to sign in…</p>}
      {state?.state === "pending" && (
        <>
          <p style={{ margin: 0 }}>Open the sign-in page and sign in with your company account. This window updates by itself when you are done.</p>
          {href ? <div><ExternalLink href={href} variant="secondary">Open the sign-in page</ExternalLink></div> : <p className="formErr">The server gave a sign-in address that is not a web page.</p>}
          <p className="note row"><span className="spin" /> Waiting for the sign-in{state.expiresAt ? `; the link works until ${new Date(state.expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" })}` : ""}.</p>
        </>
      )}
      {state?.state === "signed-in" && (
        <div className="result ok">
          <CheckCircle2 className="i" />
          <div>
            <b>Signed in.</b> The sign-in is stored encrypted and renews itself; sync whenever you like.
            {state.tools.length > 0 && <div className="toolList">{state.tools.slice(0, 16).map((t) => <code key={t}>{t}</code>)}{state.tools.length > 16 && <code>+{state.tools.length - 16} more</code>}</div>}
          </div>
        </div>
      )}
      {(state?.state === "failed" || error) && (
        <div className="result bad">
          <XCircle className="i" />
          <div>
            <b>The sign-in did not finish.</b> {state?.state === "failed" ? state.error : error}
            <div style={{ marginTop: 10 }}><button type="button" className="btn secondary sm" onClick={() => start.mutate()}><LogIn className="i" /> Try again</button></div>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function UploadExport({ projectId, source, onClose }: { projectId: string; source: SourceRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [file, setFile] = useState<File>();
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState<string>();
  const documents = source.kind === "upload" && !source.root.product;
  const send = () => {
    if (!file) return;
    setError(undefined);
    setProgress(0);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/v1/sources/${encodeURIComponent(source.id)}/upload?filename=${encodeURIComponent(file.name)}`);
    for (const [k, v] of Object.entries(authHeader(getToken()))) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader("x-kg-project", projectId);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(e.loaded / e.total);
    xhr.onload = () => {
      setProgress(undefined);
      if (xhr.status === 401) window.dispatchEvent(new Event(AUTH_EVENT));
      if (xhr.status >= 200 && xhr.status < 300) {
        const r = JSON.parse(xhr.responseText) as { stored: string; bytes: number };
        toast(`Uploaded ${r.stored} to ${source.name}; reading it now`);
        qc.invalidateQueries({ queryKey: ["sources", projectId] });
        qc.invalidateQueries({ queryKey: ["status", projectId] });
        qc.invalidateQueries({ queryKey: ["jobs", projectId] });
        onClose();
      } else setError(errorText(xhr.status, xhr.responseText));
    };
    xhr.onerror = () => {
      setProgress(undefined);
      setError("The upload did not reach the server.");
    };
    xhr.send(file);
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={documents ? `Upload to ${source.name}` : `Upload an export for ${source.name}`}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn primary" disabled={!file || progress !== undefined} aria-busy={progress !== undefined} onClick={send}>
            {progress !== undefined ? <span className="spin" /> : <Upload className="i" />} Upload
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="expFile">{documents ? "File" : "Export file"}</label>
        <input id="expFile" className="input file" type="file" accept={uploadAccept(source) || undefined} onChange={(e) => setFile(e.target.files?.[0] ?? undefined)} />
        <span className="help">
          {documents
            ? "Markdown, text, Word, PDF, slides or sheets. Each upload adds to the ones before."
            : (source.kind === "upload" ? source.root.product : source.kind) === "jira"
              ? "In Jira, export the issue search as CSV or XML (or a zip of them). A new export replaces what the last one said."
              : "In Confluence, export the space as HTML or Word (a zip). A new export replaces what the last one said."}
        </span>
      </div>
      {progress !== undefined && (
        <div className="row">
          <div className="progress grow" aria-label="Upload progress"><i style={{ width: `${Math.round(progress * 100)}%` }} /></div>
          <span className="note mono">{progress < 1 ? `${Math.round(progress * 100)}%` : "Saving…"}</span>
        </div>
      )}
      {error && <p className="formErr" role="alert">{error}</p>}
    </Dialog>
  );
}

function EditSource({ projectId, source, onClose }: { projectId: string; source: SourceRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const fields = fieldsFor(source.kind, source.route);
  const [name, setName] = useState(source.name);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, source.root[f.key] ?? ""])));
  const preset = SCHEDULE_PRESETS.some((p) => p.value === source.schedule);
  const [schedule, setSchedule] = useState(preset ? source.schedule : "custom");
  const [custom, setCustom] = useState(preset ? "" : source.schedule);
  const effective = schedule === "custom" ? custom.trim() : schedule;
  const gaps = missing(source.kind, source.route, values);
  if (!name.trim()) gaps.unshift("a name");
  if (schedule === "custom" && !isSchedule(effective)) gaps.push('a schedule like "every 30m", "every 2h" or "every 1d"');
  const m = useMutation({
    mutationFn: () => {
      const root = buildRoot(source.kind, source.route, values);
      // Fields that were set and are now empty are removed; fields this form does not show stay as they are.
      const clear = fields.map((f) => f.key).filter((k) => source.root[k] && !root[k]);
      return unwrap<SourceRecord>(
        api.PATCH("/api/v1/sources/{id}", {
          params: { ...projectHeader(projectId), path: { id: source.id } },
          body: { name: name.trim(), ...(source.kind === "channel" ? {} : { schedule: effective }), root, clear },
        } as never),
      );
    },
    onSuccess: (s) => {
      qc.invalidateQueries({ queryKey: ["sources", projectId] });
      toast(`Saved ${s.name}. The next sync reads it with the new settings.`);
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit ${source.name}`}
      wide
      onSubmit={() => gaps.length === 0 && !m.isPending && m.mutate()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={gaps.length > 0 || m.isPending} aria-busy={m.isPending}>
            {m.isPending && <span className="spin" />} Save changes
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>What it already read stays. Changing an address or scope makes the next sync read the source again from the start; unchanged pages are not stored twice. The stored token is kept (use Replace token to change it).</p>
      <div className="field">
        <label htmlFor="edName">Name</label>
        <input id="edName" className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus />
      </div>
      {fields.length > 0 && (
        <div className="fieldGrid">
          {fields.map((f) => (
            <div key={f.key} className={`field${f.key === "cql" || f.key === "jql" || f.key === "url" || f.key === "mcpUrl" || f.key === "path" || f.options ? " span2" : ""}`}>
              <label htmlFor={`ed-${f.key}`}>{f.label}{!f.required && !f.options && <span className="optional">optional</span>}</label>
              {f.options ? (
                <Select id={`ed-${f.key}`} value={values[f.key] ?? ""} onChange={(v) => setValues({ ...values, [f.key]: v })} options={f.options.map((o) => ({ value: o.value, label: o.label }))} />
              ) : (
                <input id={`ed-${f.key}`} className={f.mono ? "input mono" : "input"} value={values[f.key] ?? ""} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} placeholder={f.placeholder} spellCheck={false} autoComplete="off" />
              )}
              {f.help && <span className="help">{f.help}</span>}
            </div>
          ))}
        </div>
      )}
      {source.kind !== "channel" && (
        <div className="fieldGrid">
          <div className="field">
            <label htmlFor="edSchedule">Sync</label>
            <Select id="edSchedule" value={schedule} onChange={setSchedule} options={[...SCHEDULE_PRESETS.map((p) => ({ value: p.value, label: p.label })), { value: "custom", label: "Another interval…" }]} />
          </div>
          {schedule === "custom" && (
            <div className="field">
              <label htmlFor="edCustom">Interval</label>
              <input id="edCustom" className="input mono" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="every 30m" />
            </div>
          )}
        </div>
      )}
      {gaps.length > 0 && <p className="formErr" role="alert">Still needed: {gaps.join(", ")}.</p>}
      {m.isError && <p className="formErr" role="alert">{(m.error as Error).message}</p>}
    </Dialog>
  );
}

function SwitchRoute({ projectId, source, tokenOnly, onClose, onSwitched }: {
  projectId: string; source: SourceRecord; tokenOnly: boolean; onClose: () => void; onSwitched: (s: SourceRecord) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const options = routeChoices(source.kind, true).filter((r) => tokenOnly ? r === source.route : r !== source.route);
  const [route, setRoute] = useState<AccessRoute>(options[0] ?? source.route);
  const choices = secretChoices(source.kind, route);
  const [choice, setChoice] = useState<SecretChoice | undefined>(choices.length > 1 ? guessDeployment(source.root.baseUrl ?? "") : choices[0]);
  const [secret, setSecret] = useState<SecretInput>({});
  // Fields the new route needs that the source does not have yet (an MCP address, say).
  const extra = fieldsFor(source.kind, route).filter((f) => f.required && !source.root[f.key]);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(extra.filter((f) => f.initial).map((f) => [f.key, f.initial!])));
  const gaps = [
    ...extra.filter((f) => !(values[f.key] ?? "").trim()).map((f) => f.label),
    ...(choice && (choice !== "git-token" || tokenOnly) ? missing(source.kind, route, { ...source.root, ...values }, { choice, input: secret }).filter((g) => g.startsWith("the ")) : []),
  ];
  const m = useMutation({
    mutationFn: () =>
      unwrap<SourceRecord>(
        api.PUT("/api/v1/sources/{id}/route", {
          params: { ...projectHeader(projectId), path: { id: source.id } },
          body: { route, ...(buildSecret(choice, secret) ? { secret: buildSecret(choice, secret) } : {}), root: buildRoot(source.kind, route, values) },
        } as never),
      ),
    onSuccess: (s) => {
      qc.invalidateQueries({ queryKey: ["sources", projectId] });
      qc.invalidateQueries({ queryKey: ["credentials", projectId] });
      toast(tokenOnly ? `Replaced the token for ${s.name}` : `${s.name} now reads through ${routeLabel(s.kind, s.route)}`);
      onSwitched(s);
    },
  });
  const local = !tokenOnly && route === "local" && source.kind !== "channel";
  return (
    <Dialog
      open
      onClose={onClose}
      title={tokenOnly ? `Replace the token for ${source.name}` : `Switch how ${source.name} is read`}
      onSubmit={() => gaps.length === 0 && !m.isPending && m.mutate()}
      actions={
        <>
          <button type="button" className="btn secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={gaps.length > 0 || m.isPending || (local && !source.root.path)} aria-busy={m.isPending}>
            {m.isPending && <span className="spin" />} {tokenOnly ? "Save token" : "Switch route"}
          </button>
        </>
      }
    >
      {!tokenOnly && (
        <>
          <p style={{ margin: 0 }}>Everything already read stays. The next sync reads the source again through the new route, and unchanged pages and issues are not stored twice.</p>
          <fieldset className="field checks">
            <legend>Read it by</legend>
            {options.map((r) => (
              <label key={r} className="check">
                <input type="radio" name="newRoute" checked={route === r} onChange={() => {
                  setRoute(r);
                  const c = secretChoices(source.kind, r);
                  setChoice(c.length > 1 ? guessDeployment(source.root.baseUrl ?? "") : c[0]);
                  setValues(Object.fromEntries(fieldsFor(source.kind, r).filter((f) => f.required && !source.root[f.key] && f.initial).map((f) => [f.key, f.initial!])));
                }} />
                <span><b>{routeLabel(source.kind, r)}</b><small>{routeHelp(source.kind, r)}</small></span>
              </label>
            ))}
          </fieldset>
          {source.hasCredential && <p className="warnLine"><KeyRound className="i" /> The token or sign-in stored for the current route is deleted; a token belongs to one route.</p>}
          {local && !source.root.path && <p className="formErr">This source has no folder path to read from. Add a new source for a folder on this machine instead.</p>}
        </>
      )}
      {tokenOnly && <p style={{ margin: 0 }}>The stored token is not shown. Type the new one; the next sync reads everything again with it.</p>}
      {extra.map((f) => (
        <div key={f.key} className="field">
          <label htmlFor={`sw-${f.key}`}>{f.label}</label>
          <input id={`sw-${f.key}`} className="input mono" value={values[f.key] ?? ""} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} placeholder={f.placeholder} spellCheck={false} autoComplete="off" />
          {f.help && <span className="help">{f.help}</span>}
        </div>
      ))}
      <SecretFields choices={choices} choice={choice} setChoice={setChoice} input={secret} setInput={setSecret} optional={choice === "git-token" && !tokenOnly} replacing={tokenOnly} />
      {m.isError && <p className="formErr" role="alert">{(m.error as Error).message}</p>}
    </Dialog>
  );
}

function RemoveSource({ projectId, source, onClose }: { projectId: string; source?: SourceRecord; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: (id: string) => unwrap<{ artifacts: number; segments: number }>(api.DELETE("/api/v1/sources/{id}", { params: { ...projectHeader(projectId), path: { id } } } as never)),
    onSuccess: (r) => {
      for (const k of ["sources", "overview", "status", "credentials", "jobs"]) qc.invalidateQueries({ queryKey: [k, projectId] });
      toast(`Removed ${source?.name}: ${fmt(r.artifacts)} items and ${fmt(r.segments)} passages`);
      onClose();
    },
  });
  const c = source?.counts;
  return (
    <ConfirmDelete
      open={!!source}
      onClose={() => { m.reset(); onClose(); }}
      title={`Remove ${source?.name ?? ""}?`}
      name={source?.name ?? ""}
      confirmLabel="Remove source"
      busy={m.isPending}
      {...(m.isError ? { error: (m.error as Error).message } : {})}
      onConfirm={() => source && m.mutate(source.id)}
    >
      <p style={{ margin: 0 }}>
        This removes the source and everything read from it
        {c ? <>: <b>{fmt(c.artifacts)}</b> {c.artifacts === 1 ? "item" : "items"} and <b>{fmt(c.segments)}</b> {c.segments === 1 ? "passage" : "passages"}</> : null}
        {source?.hasCredential ? ", and its stored token or sign-in" : ""}. This cannot be undone.
      </p>
    </ConfirmDelete>
  );
}
