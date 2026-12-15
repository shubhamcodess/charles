import { useMutation } from "@tanstack/react-query";
import { Check, GitBranch, Lock, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, projectHeader, unwrap } from "../api/client";
import { timeAgo } from "../lib/format";
import { filterRepos, pickRepo, type PickedRepo } from "../lib/repos";
import { ErrorText } from "../ui/ErrorText";
import { Pill } from "../ui/States";

interface Branches { defaultBranch: string; branches: Array<{ name: string; protected: boolean }>; truncated: boolean }

/**
 * Choose repositories (a GitHub source) or one repository and its branch (a git source) from what the
 * token typed above can read. The fields below stay editable: a pasted URL still works, and for a public
 * repository no token is needed at all.
 */
export function RepoPicker({ projectId, kind, token, apiUrl, values, setValues }: {
  projectId: string;
  kind: "github" | "git";
  token?: string;
  apiUrl?: string;
  values: Record<string, string>;
  setValues: (v: Record<string, string>) => void;
}) {
  const [filter, setFilter] = useState("");
  const t = token?.trim() ?? "";
  const body = { token: t, ...(apiUrl?.trim() ? { apiUrl: apiUrl.trim() } : {}) };
  const repos = useMutation({
    mutationFn: () => unwrap<{ repos: PickedRepo[]; truncated: boolean }>(api.POST("/api/v1/sources/github/repos", { params: projectHeader(projectId), body } as never)),
  });
  const branches = useMutation({
    mutationFn: (r: PickedRepo) => unwrap<Branches>(api.POST("/api/v1/sources/github/branches", { params: projectHeader(projectId), body: { ...body, owner: r.owner, repo: r.name } } as never)),
  });
  // A new token means a new list: drop the old one so it is never shown under the wrong token.
  useEffect(() => {
    repos.reset();
    branches.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, apiUrl]);

  const shown = useMemo(() => filterRepos(repos.data?.repos ?? [], filter), [repos.data, filter]);
  const selected = kind === "github"
    ? new Set((values.repos ?? "").split(",").map((r) => r.trim()).filter(Boolean).map((r) => `${values.owner ?? ""}/${r}`.toLowerCase()))
    : new Set(repos.data?.repos.filter((r) => r.cloneUrl === values.url).map((r) => r.fullName.toLowerCase()) ?? []);

  const choose = (r: PickedRepo) => {
    const next = pickRepo(kind, values, r);
    setValues(next);
    if (kind === "git") branches.mutate(r);
  };

  if (!t)
    return (
      <div className="pickHint">
        <Search className="i" />
        <span>{kind === "github" ? "Add the token above to choose from the repositories it can read, or type them below." : "Add a GitHub token above to choose a repository and branch from a list. A public repository needs no token: paste its URL below."}</span>
      </div>
    );

  return (
    <div className="picker">
      <div className="pickerHead">
        <b>{kind === "github" ? "Repositories this token can read" : "Choose a repository and branch"}</b>
        <button type="button" className="btn secondary sm" onClick={() => repos.mutate()} disabled={repos.isPending} aria-busy={repos.isPending}>
          {repos.isPending ? <span className="spin" /> : <RefreshCw className="i" />} {repos.data ? "List again" : "List repositories"}
        </button>
      </div>
      {repos.isError && <p className="formErr" role="alert"><ErrorText error={repos.error} /></p>}
      {repos.data && (
        <>
          <div className="pickFilter">
            <Search className="i" aria-hidden />
            <input className="input" placeholder={`Filter ${repos.data.repos.length} repositories`} value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter repositories" />
          </div>
          <ul className="pickList" role="listbox" aria-multiselectable={kind === "github"} aria-label="Repositories">
            {shown.length === 0 && <li className="pickNone">No repository matches.</li>}
            {shown.map((r) => {
              const on = selected.has(r.fullName.toLowerCase());
              return (
                <li key={r.fullName}>
                  <button type="button" role="option" aria-selected={on} className={on ? "on" : undefined} onClick={() => choose(r)}>
                    <span className={kind === "github" ? "tick box" : "tick round"} aria-hidden>{on && <Check className="i" />}</span>
                    <span className="pickName mono">{r.fullName}</span>
                    {r.private ? <Pill plain><Lock className="i" /> Private</Pill> : <Pill plain>Public</Pill>}
                    {r.archived && <Pill tone="warn">Archived</Pill>}
                    <small>{r.pushedAt ? `pushed ${timeAgo(r.pushedAt)}` : ""}</small>
                  </button>
                </li>
              );
            })}
          </ul>
          {repos.data.truncated && <span className="help">Showing the 300 most recently pushed; filter or type a name below for others.</span>}
          {kind === "github" && <span className="help">One owner per source: choosing a repository of another owner starts a new selection.</span>}
        </>
      )}
      {kind === "git" && values.url && (branches.isPending || branches.data || branches.isError) && (
        <div className="field">
          <label htmlFor="pickBranch"><GitBranch className="i" /> Branch</label>
          {branches.isPending ? (
            <span className="help"><span className="spin" /> Reading branches</span>
          ) : branches.isError ? (
            <p className="formErr" role="alert"><ErrorText error={branches.error} /></p>
          ) : branches.data ? (
            <select id="pickBranch" className="input mono" value={values.branch || ""} onChange={(e) => setValues({ ...values, branch: e.target.value })}>
              <option value="">{branches.data.defaultBranch} (the default branch)</option>
              {branches.data.branches.filter((b) => b.name !== branches.data!.defaultBranch).map((b) => (
                <option key={b.name} value={b.name}>{b.name}{b.protected ? " (protected)" : ""}</option>
              ))}
            </select>
          ) : null}
        </div>
      )}
    </div>
  );
}
