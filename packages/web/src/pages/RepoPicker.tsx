import { useMutation } from "@tanstack/react-query";
import { GitBranch, Lock, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo } from "react";
import { api, projectHeader, unwrap } from "../api/client";
import { timeAgo } from "../lib/format";
import { pickRepo, type PickedRepo } from "../lib/repos";
import { ErrorText } from "../ui/ErrorText";
import { Select } from "../ui/Select";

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

  const byName = useMemo(() => new Map((repos.data?.repos ?? []).map((r) => [r.fullName, r])), [repos.data]);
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
          <Select
            id="pickRepos"
            mono
            search
            label="Repositories"
            placeholder={kind === "github" ? "Choose repositories" : "Choose a repository"}
            searchPlaceholder={`Search ${repos.data.repos.length} repositories`}
            empty="This token can't read any repositories."
            value={kind === "git" ? (repos.data.repos.find((r) => selected.has(r.fullName.toLowerCase()))?.fullName ?? "") : ""}
            onChange={(v) => { const r = byName.get(v); if (r) choose(r); }}
            multi={kind === "github" ? {
              values: repos.data.repos.filter((r) => selected.has(r.fullName.toLowerCase())).map((r) => r.fullName),
              onToggle: (v) => { const r = byName.get(v); if (r) choose(r); },
              summary: selected.size === 1 ? [...selected][0] : `${selected.size} repositories`,
            } : undefined}
            options={repos.data.repos.map((r) => ({
              value: r.fullName,
              label: r.fullName,
              text: r.fullName,
              icon: r.private ? <Lock className="i" aria-label="Private" /> : undefined,
              hint: [r.archived ? "archived" : "", r.pushedAt ? `pushed ${timeAgo(r.pushedAt)}` : ""].filter(Boolean).join(" · ") || undefined,
            }))}
            footer={repos.data.truncated ? () => "Only the 300 most recently pushed are listed; type a name below for others." : undefined}
          />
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
            <Select id="pickBranch" mono value={values.branch || ""} onChange={(v) => setValues({ ...values, branch: v })}
              search={branches.data.branches.length > 8} searchPlaceholder="Find a branch"
              options={[
                { value: "", label: branches.data.defaultBranch, text: branches.data.defaultBranch, hint: "default" },
                ...branches.data.branches.filter((b) => b.name !== branches.data!.defaultBranch).map((b) => ({
                  value: b.name, label: b.name, hint: b.protected ? "protected" : undefined,
                })),
              ]} />
          ) : null}
        </div>
      )}
    </div>
  );
}
