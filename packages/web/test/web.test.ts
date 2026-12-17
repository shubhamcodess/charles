import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { claudeCommands, genericSetup, listMcpTools, mcpJson, mcpUrlFor, shellQuote } from "../src/lib/agent.js";
import { timeAgo } from "../src/lib/format.js";
import { errorText } from "../src/lib/http.js";
import {
  ROUTES_BY_KIND, buildRoot, buildSecret, fieldsFor, guessDeployment, isRemoteGitUrl, isSchedule, missing, nextStep, partialText, routeChoices,
  scheduleLabel, secretChoices, type AccessRoute, type SourceKind,
} from "../src/lib/sources.js";
import { ROUTES } from "../../admin/src/index.js";
import { ARTIFACT_KINDS, MODALITIES } from "../../core/src/model.js";
import { HEAVY_KINDS } from "../../pipeline/src/jobs.js";
import {
  ARTIFACT_KIND_LIST, HEAVY_JOB_KINDS, JOB_KINDS, artifactKindLabel, bars, canCancel, canRetry, jobDuration, jobFilterFrom, jobFilterParams,
  jobQuery, jobSubject, jobTitle, modalityLabel, priorityLabel, rangeText, safeHttpUrl, waitingText,
} from "../src/lib/jobs.js";
import { askBody, askFilterFrom, askFilterParams, boxStyle, citeWhere, clock, FEATURES, highlight, queryWords, wordDiff } from "../src/lib/evidence.js";
import { navFor } from "../src/shell/nav.js";
import { projectPath, scopeFromPath } from "../src/shell/useScope.js";
import { currentOpenApi } from "../scripts/openapi-source.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("web app helpers", () => {
  it("reads the scope from the address and keeps the last one on admin pages", () => {
    const last = { orgId: "org_a", projectId: "prj_a" };
    expect(scopeFromPath("/o/org_1/p/prj_1/decisions", last)).toEqual({ orgId: "org_1", projectId: "prj_1", page: "decisions", admin: false });
    expect(scopeFromPath("/o/org_1/p/prj_1", last)).toMatchObject({ projectId: "prj_1", page: "overview" });
    expect(scopeFromPath("/o/org_1", last)).toEqual({ orgId: "org_1", admin: false });
    expect(scopeFromPath("/o/org_a/projects", last)).toEqual({ orgId: "org_a", projectId: "prj_a", page: "projects", admin: false });
    expect(scopeFromPath("/o/org_b/projects", last)).toEqual({ orgId: "org_b", page: "projects", admin: false });
    expect(scopeFromPath("/admin/system", last)).toEqual({ ...last, page: "system", admin: true });
    expect(scopeFromPath("/", last)).toEqual({ ...last, page: undefined, admin: false });
    expect(projectPath("org 1", "prj/1", "jobs")).toBe("/o/org%201/p/prj%2F1/jobs");
  });

  it("says how long ago in words", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(timeAgo(undefined, now)).toBe("never");
    expect(timeAgo("2026-12-15T11:59:30Z", now)).toBe("just now");
    expect(timeAgo("2026-12-15T11:55:00Z", now)).toBe("5 min ago");
    expect(timeAgo("2026-12-15T09:00:00Z", now)).toBe("3 h ago");
    expect(timeAgo("2026-12-13T12:00:00Z", now)).toBe("2 d ago");
  });

  it("hides operator pages from a project key", () => {
    const names = (op: boolean) => navFor(op).flatMap((g) => g.items.map((i) => i.label));
    expect(names(true)).toEqual(expect.arrayContaining(["Organizations", "API keys", "Credentials", "Snapshots", "System"]));
    const key = names(false);
    for (const hidden of ["Organizations", "API keys", "Credentials", "Snapshots", "Projects", "Code graph"]) expect(key).not.toContain(hidden);
    expect(key).toEqual(expect.arrayContaining(["Overview", "Ask and search", "System"]));
  });

  it("builds the agent setup like kg mcp-config, with the key only when one was just made", () => {
    expect(mcpUrlFor("http://127.0.0.1:8790")).toBe("http://127.0.0.1:8790/mcp");
    expect(mcpUrlFor("http://127.0.0.1:8790", "https://kg.example/")).toBe("https://kg.example/mcp");
    expect(mcpUrlFor("x", "https://kg.example/mcp")).toBe("https://kg.example/mcp");
    const base = { mcpUrl: "http://127.0.0.1:8790/mcp" };
    expect(JSON.parse(mcpJson(base))).toEqual({
      mcpServers: { knowledge: { type: "http", url: base.mcpUrl, headers: { Authorization: "Bearer ${KG_API_KEY}" } } },
    });
    const paired = JSON.parse(mcpJson({ ...base, key: "kgp_abc", codeGraphUrl: "http://localhost:9090/mcp" }));
    expect(paired.mcpServers.knowledge.headers.Authorization).toBe("Bearer kgp_abc");
    expect(paired.mcpServers["code-graph"]).toEqual({ type: "http", url: "http://localhost:9090/mcp", headers: { Authorization: "Bearer ${CODE_GRAPH_API_KEY}" } });
    expect(claudeCommands(base)).toBe('claude mcp add --transport http knowledge http://127.0.0.1:8790/mcp --header "Authorization: Bearer $KG_API_KEY"');
    expect(claudeCommands({ ...base, key: "kgp_abc" })).toContain("--header 'Authorization: Bearer kgp_abc'");
    expect(claudeCommands({ ...base, codeGraphUrl: "http://g/mcp" }).split("\n")).toHaveLength(2);
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(genericSetup(base)).toContain("Bearer <KG_API_KEY>");
  });

  it("checks an agent's connection by listing the server's tools, in JSON or as an event stream", async () => {
    const tools = { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "ask_context" }, { name: "search_knowledge" }] } };
    const seen: RequestInit[] = [];
    const answer = (body: string, status = 200) => (async (_u: unknown, init?: RequestInit) => {
      seen.push(init!);
      return new Response(body, { status });
    }) as typeof fetch;
    expect(await listMcpTools("http://x/mcp", "k1", answer(JSON.stringify(tools)))).toEqual(["ask_context", "search_knowledge"]);
    expect(new Headers(seen[0]!.headers).get("authorization")).toBe("Bearer k1");
    expect(await listMcpTools("http://x/mcp", "k1", answer(`event: message\ndata: ${JSON.stringify(tools)}\n\n`))).toHaveLength(2);
    await expect(listMcpTools("http://x/mcp", "bad", answer("{}", 401))).rejects.toThrow(/did not accept/);
    await expect(listMcpTools("http://x/mcp", "k", answer(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "nope" } })))).rejects.toThrow("nope");
  });

  it("shows the server's own words when a snapshot upload fails", () => {
    expect(errorText(409, JSON.stringify({ error: "project prj_a already exists" }))).toBe("project prj_a already exists");
    expect(errorText(413, "")).toMatch(/larger/);
    expect(errorText(500, "<html>")).toBe("The server answered 500.");
  });

  it("has an up-to-date copy of the API description (run pnpm --filter @kg/web gen:api)", () => {
    const committed = JSON.parse(readFileSync(join(here, "..", "openapi.json"), "utf8"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(currentOpenApi())));
  });
});

describe("source forms (6e)", () => {
  it("offers the same routes per kind as the server accepts", () => {
    expect(ROUTES_BY_KIND).toEqual(ROUTES);
  });

  it("hides routes that read this machine's disk unless the server allows them", () => {
    expect(routeChoices("git", false)).toEqual(["rest-token"]);
    expect(routeChoices("git", true)).toEqual(["rest-token", "local"]);
    expect(routeChoices("folder", false)).toEqual([]);
    expect(routeChoices("upload", false)).toEqual(["export-upload"]);
    expect(routeChoices("channel", false)).toEqual(["local"]);
  });

  it("asks for every root key the connectors read, and nothing else", () => {
    const keys = (k: SourceKind, r: AccessRoute) => fieldsFor(k, r).map((f) => f.key);
    expect(keys("git", "rest-token")).toEqual(["url", "branch", "repo", "maxCommits"]);
    expect(keys("git", "local")).toEqual(["path", "branch", "repo"]);
    expect(keys("github", "rest-token")).toEqual(["owner", "repos", "apiUrl"]);
    expect(keys("confluence", "rest-token")).toEqual(["baseUrl", "scopeMode", "space", "pageId", "label", "cql", "liveRead", "inventoryIntervalMinutes"]);
    expect(buildRoot("confluence", "rest-token", { scopeMode: "single", liveRead: "true" }).liveRead).toBe("true");
    expect(buildRoot("confluence", "rest-token", { scopeMode: "space", liveRead: "true" }).liveRead).toBeUndefined();
    expect(keys("confluence", "mcp-oauth")).toEqual(["mcpUrl", "baseUrl", "scopeMode", "space", "pageId", "label", "cql"]);
    expect(missing("confluence", "rest-token", { baseUrl: "https://wiki.test", scopeMode: "single", space: "OPS" })).toContain("a numeric page id");
    expect(keys("jira", "rest-token")).toEqual(["baseUrl", "jql", "projectKey", "boardId", "fields"]);
    expect(keys("jira", "mcp-oauth")).toEqual(["mcpUrl", "baseUrl", "jql", "projectKey"]);
    expect(keys("upload", "export-upload")).toEqual(["product"]);
    expect(keys("channel", "local")).toEqual([]);
    // No form offers a path except on the local route.
    for (const [k, routes] of Object.entries(ROUTES_BY_KIND)) for (const r of routes) if (r !== "local") expect(keys(k as SourceKind, r)).not.toContain("path");
  });

  it("builds the root and the secret the API takes", () => {
    expect(buildRoot("github", "rest-token", { owner: " acme ", repos: "shop-api,  shop-web\nmobile", apiUrl: "", stray: "x" })).toEqual({ owner: "acme", repos: "shop-api,shop-web,mobile" });
    expect(buildRoot("upload", "export-upload", { product: "" })).toEqual({});
    expect(buildSecret("atlassian-cloud", { email: "me@acme.com", token: "tok" })).toEqual({ kind: "atlassian-token", value: "me@acme.com:tok" });
    expect(buildSecret("atlassian-cloud", { token: "tok" })).toBeUndefined();
    expect(buildSecret("atlassian-dc", { token: " pat " })).toEqual({ kind: "atlassian-pat", value: "pat" });
    expect(buildSecret("github-pat", { token: "github_pat_1" })).toEqual({ kind: "github-pat", value: "github_pat_1" });
    expect(buildSecret("git-token", { token: "" })).toBeUndefined();
    expect(buildSecret(undefined, { token: "x" })).toBeUndefined();
    expect(secretChoices("jira", "rest-token")).toEqual(["atlassian-cloud", "atlassian-dc"]);
    expect(secretChoices("jira", "mcp-oauth")).toEqual([]);
    expect(guessDeployment("https://acme.atlassian.net")).toBe("atlassian-cloud");
    expect(guessDeployment("https://jira.acme.internal")).toBe("atlassian-dc");
  });

  it("says what is still missing", () => {
    expect(missing("confluence", "rest-token", { baseUrl: "https://acme.atlassian.net/wiki" }, { choice: "atlassian-cloud", input: {} }))
      .toEqual(["a space key, page id or label", "the account email", "the API token"]);
    expect(missing("confluence", "mcp-oauth", { mcpUrl: "https://mcp.atlassian.com/v1/mcp", space: "ENG" })).toEqual([]);
    expect(missing("git", "rest-token", { url: "/srv/repo" }, { choice: "git-token", input: {} })).toEqual(["a remote URL (https://, ssh:// or git@host:path)"]);
    expect(missing("github", "rest-token", { owner: "acme", repos: "*" }, { choice: "github-pat", input: { token: "t" } })).toEqual([]);
  });

  it("knows a remote git URL as the server does", () => {
    for (const u of ["https://github.com/acme/a.git", "git@github.com:acme/a.git", "ssh://git@host/a.git"]) expect(isRemoteGitUrl(u), u).toBe(true);
    for (const u of ["/srv/a", "file:///srv/a", "ext::sh -c id", "--upload-pack=id", "-x@host:repo", "git@host:-oProxy"]) expect(isRemoteGitUrl(u), u).toBe(false);
  });

  it("reads schedules and source state in words", () => {
    expect(scheduleLabel("manual")).toBe("Only when I sync");
    expect(scheduleLabel("every 30m")).toBe("Every 30 minutes");
    expect(scheduleLabel("every 1d")).toBe("Every day");
    expect(isSchedule("every 2h")).toBe(true);
    expect(isSchedule("every two hours")).toBe(false);
    expect(partialText(["restrictions", "comments"])).toBe("page permissions and comments");
    expect(partialText(["changelog", "comments", "restrictions"])).toBe("change history, comments and page permissions");
    expect(nextStep({ kind: "jira", route: "mcp-oauth", hasCredential: false, root: {} })).toBe("sign-in");
    expect(nextStep({ kind: "jira", route: "export-upload", hasCredential: false, root: {} })).toBe("upload");
    expect(nextStep({ kind: "jira", route: "export-upload", hasCredential: false, root: { path: "/data/up/x.csv" } })).toBeUndefined();
  });
});

describe("jobs and items (6f)", () => {
  it("knows every job kind, artifact kind and modality the server has, and which jobs are heavy", () => {
    expect([...JOB_KINDS].sort()).toEqual(["conventions", "embed", "media", "reembed", "relink", "sync-source", "verify"]);
    expect([...HEAVY_JOB_KINDS].sort()).toEqual([...HEAVY_KINDS].sort());
    expect([...ARTIFACT_KIND_LIST].sort()).toEqual([...ARTIFACT_KINDS].sort());
    for (const m of MODALITIES) expect(modalityLabel(m)).not.toBe(m);
    expect(artifactKindLabel("pull-request", true)).toBe("Pull requests");
    expect(artifactKindLabel("image")).toBe("Picture");
    expect(artifactKindLabel("meeting")).toBe("Meeting");
    expect(artifactKindLabel("design_doc")).toBe("Design doc");
  });

  it("reads and writes the jobs filter in the page address, dropping what it does not know", () => {
    const f = jobFilterFrom(new URLSearchParams("state=failed&kind=media&source=src_1&offset=50"));
    expect(f).toEqual({ state: "failed", kind: "media", source: "src_1", offset: 50 });
    expect(jobFilterFrom(new URLSearchParams("state=sleeping&kind=dance&offset=-4"))).toEqual({ offset: 0 });
    expect(jobFilterParams({ ...f, offset: 0 })).toEqual({ state: "failed", kind: "media", source: "src_1" });
    expect(jobQuery(f, 25)).toEqual({ limit: 25, offset: 50, state: "failed", kind: "media", source: "src_1" });
  });

  it("describes a job in words", () => {
    const names = (id: string) => (id === "src_1" ? "Engineering wiki" : undefined);
    expect(jobSubject({ payload: { sourceId: "src_1" } }, names)).toBe("Engineering wiki");
    expect(jobSubject({ payload: { sourceId: "src_1", doc: { title: "standup.m4a" } } }, names)).toBe("standup.m4a");
    expect(jobSubject({ payload: {} })).toBeUndefined();
    expect(jobTitle({ kind: "sync-source", payload: { sourceId: "src_9" } }, names)).toBe("Sync: src_9");
    expect([priorityLabel(0), priorityLabel(50), priorityLabel(100)]).toEqual(["Started by hand", "Scheduled", "Backfill"]);
    const t0 = Date.parse("2026-12-15T10:00:00Z");
    expect(jobDuration({ startedAt: "2026-12-15T10:00:00Z", finishedAt: "2026-12-15T10:01:20Z" })).toBe("1 min 20 s");
    expect(jobDuration({ startedAt: "2026-12-15T10:00:00Z" }, t0 + 9_000)).toBe("9 s");
    expect(jobDuration({ startedAt: "2026-12-15T08:00:00Z", finishedAt: "2026-12-15T10:00:00Z" })).toBe("2 h");
    expect(jobDuration({})).toBeUndefined();
    expect(waitingText({ state: "queued", kind: "media" }, t0)).toMatch(/heavy/);
    expect(waitingText({ state: "queued", kind: "embed", notBefore: "2026-12-15T10:05:00Z" }, t0)).toMatch(/waits/);
    expect(waitingText({ state: "running", kind: "media" }, t0)).toBeUndefined();
    expect([canCancel({ state: "queued" }), canCancel({ state: "running" }), canRetry({ state: "failed" }), canRetry({ state: "cancelled" }), canRetry({ state: "done" })]).toEqual([true, false, true, true, false]);
  });

  it("scales bars, counts pages and only links to web addresses", () => {
    expect(bars({ page: 4, issue: 8, image: 0 })).toEqual([{ key: "issue", n: 8, share: 1 }, { key: "page", n: 4, share: 0.5 }]);
    expect(bars(undefined)).toEqual([]);
    expect(rangeText(25, 25, 230)).toBe("26–50 of 230");
    expect(rangeText(0, 0, 0)).toBe("none");
    expect(safeHttpUrl("https://acme.atlassian.net/wiki/x")).toBe("https://acme.atlassian.net/wiki/x");
    expect(safeHttpUrl("javascript:alert(1)")).toBeUndefined();
    expect(safeHttpUrl("not a url")).toBeUndefined();
  });
});

describe("ask, search and the reader (6g)", () => {
  it("keeps the filter in the address and drops bad values", () => {
    const f = askFilterFrom(new URLSearchParams("q=outbox&mode=search&kind=page,Bad Kind,issue&source=src_1&asOf=2026-11-30&history=1&offset=20"));
    expect(f).toEqual({ q: "outbox", mode: "search", kinds: ["page", "issue"], source: "src_1", asOf: "2026-11-30", history: true, offset: 20 });
    expect(askFilterParams(f)).toEqual({ q: "outbox", mode: "search", kind: "page,issue", source: "src_1", asOf: "2026-11-30", history: "1", offset: "20" });
    expect(askFilterFrom(new URLSearchParams("asOf=next tuesday&offset=-4")).asOf).toBeUndefined();
    // Ask is the default mode, and kinds and paging belong to search only.
    const scoped = askFilterFrom(new URLSearchParams("q=why&source=wiki&page=42&budget=1000&retrieval=live"));
    expect(askFilterParams(scoped)).toEqual({ q: "why", source: "wiki", page: "42", budget: "1000" });
    expect(askBody(scoped)).toEqual({ question: "why", sourceIds: ["wiki"], pageId: "42", budgetTokens: 1000, mode: "local_only" });
    expect(askBody({ ...scoped, mode: "search" })).not.toHaveProperty("pageId");
    const searchMode = askFilterFrom(new URLSearchParams(askFilterParams({ ...scoped, mode: "search" })));
    expect(askBody({ ...searchMode, mode: "ask" })).toEqual(askBody(scoped));
    expect(askBody(searchMode)).not.toHaveProperty("budgetTokens");
    expect(askBody(askFilterFrom(new URLSearchParams("q=why&page=42&budget=-1")))).toEqual({ question: "why" });
    const a = askFilterFrom(new URLSearchParams("q=why&kind=page&offset=10"));
    expect(askFilterParams(a)).toEqual({ q: "why" });
  });

  it("sends ask the sources, date and history, and search its kinds and page too", () => {
    const f = askFilterFrom(new URLSearchParams("q= refunds &source=src_1&asOf=2026-11-30&history=1&kind=page"));
    expect(askBody(f)).toEqual({ question: "refunds", sourceIds: ["src_1"], asOf: "2026-11-30T23:59:59.999Z", history: true });
    expect(askBody({ ...f, mode: "search", offset: 10 })).toEqual({ query: "refunds", sourceIds: ["src_1"], asOf: "2026-11-30T23:59:59.999Z", history: true, kinds: ["page"], limit: 10, offset: 10 });
  });

  it("says where a passage sits", () => {
    expect(clock(75)).toBe("1:15");
    expect(clock(3725)).toBe("1:02:05");
    expect(citeWhere({ headingPath: ["Runbook", "Refunds", "Over 500"], lineStart: 4, lineEnd: 9 }, "Runbook")).toBe("Refunds › Over 500 · lines 4–9");
    expect(citeWhere({ timeStart: 75, timeEnd: 125 })).toBe("1:15–2:05");
    expect(citeWhere({ page: 3, box: [1, 2, 3, 4] })).toBe("page 3 · a region of the picture");
    expect(citeWhere(undefined)).toBe("");
  });

  it("marks the words of the query, not common ones", () => {
    expect(queryWords("What does the outbox relay do?")).toEqual(["outbox", "relay"]);
    const parts = highlight("The relay reads the Outbox and relays events.", "outbox relay");
    expect(parts.filter((p) => p.hit).map((p) => p.t)).toEqual(["relay", "Outbox", "relays"]);
    expect(parts.map((p) => p.t).join("")).toBe("The relay reads the Outbox and relays events.");
    expect(highlight("a (b) c", "(b")).toEqual([{ t: "a (b) c", hit: false }]);
  });

  it("names every part of the score the ranker gives", () => {
    expect(FEATURES.map((f) => f.key).sort()).toEqual(["authority", "freshness", "fusion", "popularity", "proximity", "rerank", "status", "verified"]);
  });

  it("draws a picture region in percentages, inside the picture", () => {
    expect(boxStyle([620, 360, 290, 120], 960, 540)).toEqual({ left: "64.58%", top: "66.67%", width: "30.21%", height: "22.22%" });
    expect(boxStyle([900, 500, 400, 400], 1000, 1000)).toEqual({ left: "90%", top: "50%", width: "10%", height: "40%" });
    expect(boxStyle(undefined, 10, 10)).toBeUndefined();
    expect(boxStyle([1, 1, 1, 1], 0, 10)).toBeUndefined();
  });

  it("shows what changed between two versions, word by word", () => {
    const d = wordDiff("Refunds over 500 euros need one approver.", "Refunds over 500 euros need a second approver.");
    expect(d.filter((p) => p.op === "del").map((p) => p.t.trim())).toEqual(["one"]);
    expect(d.filter((p) => p.op === "add").map((p) => p.t.trim())).toEqual(["a second"]);
    expect(d.filter((p) => p.op !== "add").map((p) => p.t).join("")).toBe("Refunds over 500 euros need one approver.");
    expect(d.filter((p) => p.op !== "del").map((p) => p.t).join("")).toBe("Refunds over 500 euros need a second approver.");
    expect(wordDiff("a b", "c d", 1)).toEqual([{ t: "a b", op: "del" }, { t: "c d", op: "add" }]);
  });
});

describe("errors as a headline and a list", () => {
  it("names known causes in plain words and shortens the rest", async () => {
    const { errorHeadline } = await import("../src/lib/errors");
    expect(errorHeadline("connect ECONNREFUSED 127.0.0.1:7687")).toBe("Could not reach the server");
    expect(errorHeadline("HTTP 401 from https://api.github.com/user: Bad credentials")).toBe("The sign-in was not accepted");
    expect(errorHeadline("not signed in to the MCP server; sign in and sync again")).toBe("The sign-in was not accepted");
    expect(errorHeadline("ffmpeg exited with code 1; Invalid data found when processing input")).toBe("Ffmpeg exited with code 1");
    expect(errorHeadline("Error: the folder does not exist")).toBe("The folder does not exist");
    expect(errorHeadline("")).toBe("Something went wrong");
    expect(errorHeadline("whisper: audio stream could not be decoded (a.m4a); ffmpeg exited with code 1")).toBe("Whisper: audio stream could not be decoded (a.m4a)");
    expect(errorHeadline("x".repeat(200)).length).toBeLessThanOrEqual(90);
  });
  it("keeps every part of the message, one per line, with the request", async () => {
    const { errorDetails } = await import("../src/lib/errors");
    expect(errorDetails("ffmpeg exited with code 1; Invalid data found. Check the file\nat readMedia (media.ts:12)", { status: 502, path: "/api/v1/jobs/j1/retry" })).toEqual([
      "ffmpeg exited with code 1", "Invalid data found", "Check the file", "at readMedia (media.ts:12)", "Status 502", "Request /api/v1/jobs/j1/retry",
    ]);
    expect(errorDetails("a; a; b")).toEqual(["a", "b"]);
    expect(errorDetails("whisper: audio could not be decoded; ffmpeg exited with code 1: Invalid data")).toEqual(["whisper: audio could not be decoded", "ffmpeg exited with code 1", "Invalid data"]);
    expect(errorDetails(Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"))).toHaveLength(13);
  });
});

describe("repository pickers", () => {
  const r = (owner: string, name: string) => ({ owner, name, fullName: `${owner}/${name}`, private: true, archived: false, defaultBranch: "main", cloneUrl: `https://github.com/${owner}/${name}.git` });
  it("filters by every word", async () => {
    const { filterRepos } = await import("../src/lib/repos");
    const all = [r("acme", "shop-api"), r("acme", "shop-web"), r("ravi", "dotfiles")];
    expect(filterRepos(all, "shop web").map((x) => x.name)).toEqual(["shop-web"]);
    expect(filterRepos(all, "  ")).toHaveLength(3);
  });
  it("toggles repositories of one owner for a GitHub source, and starts again for another owner", async () => {
    const { pickRepo } = await import("../src/lib/repos");
    let v: Record<string, string> = { apiUrl: "" };
    v = pickRepo("github", v, r("acme", "shop-api"));
    v = pickRepo("github", v, r("acme", "shop-web"));
    expect(v).toMatchObject({ owner: "acme", repos: "shop-api, shop-web" });
    v = pickRepo("github", v, r("acme", "shop-api"));
    expect(v.repos).toBe("shop-web");
    v = pickRepo("github", { owner: "acme", repos: "*" }, r("acme", "payments"));
    expect(v.repos).toBe("payments");
    v = pickRepo("github", v, r("ravi", "dotfiles"));
    expect(v).toMatchObject({ owner: "ravi", repos: "dotfiles" });
  });
  it("sets the clone URL and name for a git source and goes back to the default branch", async () => {
    const { pickRepo } = await import("../src/lib/repos");
    expect(pickRepo("git", { branch: "develop", maxCommits: "500" }, r("acme", "shop-api"))).toEqual({ url: "https://github.com/acme/shop-api.git", repo: "shop-api", branch: "", maxCommits: "500" });
  });
});

describe("decisions page", () => {
  const entry = (o: Record<string, unknown>) => ({ at: "2026-10-01T00:00:00.000Z", type: "passage", id: "seg_a", kind: "page", title: "t", text: "x", authority: 1, authors: [], decisionWording: true, relevance: 1, ...o }) as never;

  it("reads and writes the page's address, dropping what is the default", async () => {
    const { decisionsFilterFrom, decisionsFilterParams } = await import("../src/lib/decisions");
    const f = decisionsFilterFrom(new URLSearchParams("tab=changes&by=epic&bucket=month&asOf=2026-10-15&q=%20retries%20"));
    expect(f).toMatchObject({ tab: "changes", by: "epic", bucket: "month", asOf: "2026-10-15", q: " retries " });
    expect(decisionsFilterParams(f)).toEqual({ tab: "changes", by: "epic", bucket: "month", asOf: "2026-10-15", q: "retries" });
    expect(decisionsFilterFrom(new URLSearchParams("tab=nope&by=team&asOf=yesterday"))).toMatchObject({ tab: "decisions", by: "repo", bucket: "week" });
    expect(decisionsFilterFrom(new URLSearchParams("asOf=yesterday")).asOf).toBeUndefined();
  });

  it("counts a passage as replaced only once the date has passed its replacement", async () => {
    const { replacedBy, asOfInstant } = await import("../src/lib/decisions");
    const e = entry({ replacedAt: "2026-11-02T09:00:00.000Z" });
    expect(replacedBy(e)).toBe("2026-11-02T09:00:00.000Z");
    expect(replacedBy(e, "2026-11-01")).toBeUndefined();
    expect(replacedBy(e, "2026-11-02")).toBe("2026-11-02T09:00:00.000Z");
    expect(replacedBy(entry({ type: "recorded", status: "superseded", supersededBy: "dec_b" }))).toBe("replaced");
    expect(replacedBy(entry({ type: "recorded", status: "accepted" }))).toBeUndefined();
    expect(asOfInstant("2026-11-02")).toBe("2026-11-02T23:59:59.999Z");
    expect(asOfInstant()).toBeUndefined();
  });

  it("shows a recorded decision as it stood on the chosen day", async () => {
    const { asOfEntry, replacedBy } = await import("../src/lib/decisions");
    const e = entry({ type: "recorded", id: "dec_a", status: "superseded", supersededBy: "dec_b" });
    const then = asOfEntry(e, new Map([["dec_a", { status: "accepted" }]]));
    expect(then.status).toBe("accepted");
    expect(replacedBy(then, "2026-11-01")).toBeUndefined();
    expect(asOfEntry(e, new Map())).toBe(e);
    const passage = entry({ id: "dec_a" });
    expect(asOfEntry(passage, new Map([["dec_a", { status: "accepted" }]]))).toBe(passage);
  });

  it("splits names, labels decisions and scales change bars against the busiest bucket", async () => {
    const { splitNames, decisionLabel, barHeights, decisionStatus } = await import("../src/lib/decisions");
    expect(splitNames(" OutboxRelay, payments\nOutboxRelay,, ")).toEqual(["OutboxRelay", "payments"]);
    expect(decisionLabel({ statement: "The relay   backs off for an hour." } as never, 18)).toBe("The relay backs o…");
    const c = (commits: number) => ({ commits, prsOpened: 0, prsMerged: 0, ticketsCreated: 0, ticketsResolved: 0 });
    expect(barHeights([[c(2), c(4)], [c(1)]])).toEqual([[0.5, 1], [0.25]]);
    expect(barHeights([[c(0)]])).toEqual([[0]]);
    expect(decisionStatus("superseded").label).toBe("Replaced");
    expect(decisionStatus("accepted").tone).toBe("ok");
  });
});

describe("channel helpers", () => {
  it("makes initials and a stable colour for an author", async () => {
    const { initials, authorColor } = await import("../src/lib/channel.js");
    expect(initials("Asha Rao")).toBe("AR");
    expect(initials("meera")).toBe("ME");
    expect(initials("  ")).toBe("?");
    expect(authorColor("raj")).toBe(authorColor("Raj"));
    expect(authorColor("raj")).toBeGreaterThanOrEqual(1);
    expect(authorColor("raj")).toBeLessThanOrEqual(6);
  });

  it("finds links in typed text without trailing punctuation", async () => {
    const { urlsIn, shortUrl } = await import("../src/lib/channel.js");
    expect(urlsIn("See https://acme.atlassian.net/browse/PAY-12. Also (http://x.io/a), again https://acme.atlassian.net/browse/PAY-12")).toEqual([
      "https://acme.atlassian.net/browse/PAY-12",
      "http://x.io/a",
    ]);
    expect(shortUrl("https://acme.atlassian.net/browse/PAY-12/")).toBe("acme.atlassian.net/browse/PAY-12");
    expect(shortUrl("not a url")).toBe("not a url");
  });

  it("formats times, orders pages oldest first and names recordings", async () => {
    const { clock, conversation, recordingName } = await import("../src/lib/channel.js");
    expect(clock(74)).toBe("1:14");
    expect(clock(3725)).toBe("1:02:05");
    const e = (id: string) => ({ id }) as never;
    expect(conversation([{ entries: [e("c"), e("b")], more: true }, { entries: [e("a")], more: false }] as never).map((x) => (x as { id: string }).id)).toEqual(["a", "b", "c"]);
    const at = new Date("2026-12-15T07:05:09Z");
    expect(recordingName("audio/webm;codecs=opus", at)).toBe("voice-note-20261215T070509.webm");
    expect(recordingName("audio/mp4", at)).toMatch(/\.m4a$/);
  });
});

import { claimLine, claimOrder, codeName, learnSummary, readableEvidence, signed, verdictNote, weightRows } from "../src/lib/verify.js";

describe("verification and ranking helpers", () => {
  it("reads symbol keys as short code names", () => {
    expect(codeName("shop::method::com.shop.OrderService::refund(String)")).toBe("OrderService.refund(String)");
    expect(codeName("shop::class::com.shop.OrderService")).toBe("OrderService");
    expect(codeName("plain")).toBe("plain");
  });

  it("says evidence in words, without packages", () => {
    expect(readableEvidence("calls: com.shop.LedgerClient.send")).toBe("in the code it calls LedgerClient.send");
    expect(readableEvidence("com.shop.LegacyReturnGateway no longer exists")).toBe("LegacyReturnGateway no longer exists");
  });

  it("states a claim from its parts", () => {
    expect(claimLine({ subject: "shop::class::com.shop.A", predicate: "exists" })).toBe("A");
    expect(claimLine({ subject: "shop::class::com.shop.A", predicate: "behaviour" })).toBe("what A does");
    expect(claimLine({ subject: "shop::class::com.shop.A", predicate: "calls", object: "shop::class::com.shop.B" })).toMatch(/^A .* B$/);
  });

  it("drops the stored prefix from a person's note and sorts contradicted first", () => {
    expect(verdictNote("human:ops-key: page needs a rewrite")).toBe("page needs a rewrite");
    expect(verdictNote("human")).toBeUndefined();
    const c = (verdict?: "supported" | "contradicted" | "insufficient") => ({ verdict }) as never;
    expect([c("supported"), c(), c("contradicted")].sort(claimOrder).map((x: { verdict?: string }) => x.verdict)).toEqual(["contradicted", undefined, "supported"]);
  });

  it("compares weights and explains a dry run", () => {
    const base = { rerank: 0.5, fusion: 0.1, freshness: 0.1, authority: 0.1, proximity: 0.1, popularity: 0.05, verified: 0.05, statusPenalty: 0.3 };
    const rows = weightRows({ ...base, rerank: 0.6 }, base);
    expect(rows[0]).toMatchObject({ key: "rerank", now: 0.6, other: 0.5, nowBar: 1 });
    expect(signed(rows[0]!.change)).toBe("+0.100");
    expect(signed(0)).toBe("0");
    const report = { heldOut: { pairs: 20, before: 0.5, after: 0.6 }, reason: "better" } as never;
    expect(learnSummary(report)).toBe("On 20 held-back pairs, the proposal orders 10% more correctly (50% now, 60% proposed).");
    expect(learnSummary({ heldOut: { pairs: 0, before: 0, after: 0 }, reason: "not enough marks yet" } as never)).toBe("Not enough marks yet");
  });
});

describe("code view helpers (6k)", () => {
  it("never links into the code graph's own UI: agents use both products through MCP", async () => {
    const code = await import("../src/lib/code.js");
    const format = await import("../src/lib/format.js");
    expect("codeGraphNodeUrl" in code).toBe(false);
    expect("codeGraphUiUrl" in format).toBe(false);
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = new URL("../src", import.meta.url).pathname;
    const files: string[] = [];
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.tsx?$/.test(f)) files.push(p); } };
    walk(src);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/\/node\?|Open in the code graph|Open the code graph|Opens its UI|codeProject/);
    }
  });

  it("builds the stable address and the in-project path", async () => {
    const { stableCodeAddress, codeViewPath } = await import("../src/lib/code.js");
    expect(stableCodeAddress("http://localhost:8790", "prj_shop", "a::b::C")).toBe("http://localhost:8790/code?key=a%3A%3Ab%3A%3AC&project=prj_shop");
    expect(codeViewPath("/o/x/p/prj_shop", "a::b::C")).toBe("/o/x/p/prj_shop/code?key=a%3A%3Ab%3A%3AC");
  });

  it("names code plainly and tells apart repeated names", async () => {
    const { codeWhere, qualifiedName, distinctNames, codeKindLabel } = await import("../src/lib/code.js");
    expect(codeWhere({ repo: "payments", path: "src/R.java", line: 12 })).toBe("payments · src/R.java:12");
    expect(codeWhere({ repo: "payments" })).toBe("payments");
    expect(qualifiedName("shop::method::com.shop.R::approve(Refund)")).toBe("com.shop.R.approve(Refund)");
    expect(qualifiedName("shop::class::com.shop.R")).toBe("com.shop.R");
    expect(qualifiedName("odd")).toBe("odd");
    const named = distinctNames([
      { symbolKey: "shop::class::com.shop.orders.OrderService", name: "OrderService" },
      { symbolKey: "shop::class::com.shop.OrderService", name: "OrderService" },
      { symbolKey: "shop::class::com.shop.OutboxRelay", name: "OutboxRelay" },
    ]).map((m) => m.name);
    expect(named).toEqual(["orders.OrderService", "shop.OrderService", "OutboxRelay"]);
    expect(codeKindLabel("config-key")).toBe("Config key");
    expect(codeKindLabel("weird")).toBe("weird");
  });
});

describe("conventions helpers (6l)", () => {
  const base = { id: "c", repo: "shop", examples: [], support: 3, total: 3, confirmed: false } as const;
  it("sorts a convention into waiting, rule or not a rule", async () => {
    const { conventionState } = await import("../src/lib/conventions.js");
    expect(conventionState({ kind: "review", confirmed: false })).toBe("waiting");
    expect(conventionState({ kind: "review", confirmed: true })).toBe("rule");
    expect(conventionState({ kind: "commit", confirmed: false })).toBe("rule");
    expect(conventionState({ kind: "commit", confirmed: false, rejected: true })).toBe("rejected");
    expect(conventionState({ kind: "review", confirmed: false, rejected: true })).toBe("rejected");
  });
  it("reads the reviewers' words, the support and the examples", async () => {
    const { reviewAsk, supportLine, share, reviewExample } = await import("../src/lib/conventions.js");
    expect(reviewAsk('Reviewers ask: "Log the order id."')).toBe("Log the order id.");
    expect(reviewAsk("Log the order id with every error.")).toBeUndefined();
    expect(supportLine({ kind: "commit", support: 19, total: 27 })).toBe("Followed by 19 of 27 commits");
    expect(supportLine({ kind: "review", support: 1, total: 1 })).toBe("Asked on 1 pull request");
    expect(share({ support: 19, total: 27 })).toBe(70);
    expect(share({ support: 0, total: 0 })).toBe(0);
    expect(reviewExample("#67 Priya: Please add a test.")).toEqual({ pr: "67", reviewer: "Priya", text: "Please add a test." });
    expect(reviewExample("#67: Please add a test.")).toEqual({ pr: "67", text: "Please add a test." });
    expect(reviewExample("free text")).toEqual({ text: "free text" });
  });
  it("orders repositories and rules", async () => {
    const { reposOf, byStrength } = await import("../src/lib/conventions.js");
    expect(reposOf([{ repo: "b" }, { repo: "a" }, { repo: "b" }, {}])).toEqual(["b", "a"]);
    const list = [
      { ...base, id: "1", kind: "commit" as const, rule: "x", support: 5, total: 10 },
      { ...base, id: "2", kind: "commit" as const, rule: "y", support: 9, total: 10 },
      { ...base, id: "3", kind: "review" as const, rule: "z" },
    ];
    expect([...list].sort(byStrength).map((c) => c.id)).toEqual(["3", "2", "1"]);
  });
});

import { fullId, isFullId, shortenAddress, shortId, urlId } from "../src/lib/ids.js";

describe("short ids in addresses and on screen", () => {
  const art = "art_52634f47ea902e8514c47907cc1296bf";
  const src = "src_5e616b4f39238f06d99ef32d892d8daa";
  it("shortens generated ids and leaves readable ones alone", () => {
    expect(shortId(art)).toBe("52634f47");
    expect(shortId("prj_shop")).toBe("prj_shop");
    expect(shortId("eval-org")).toBe("eval-org");
    expect(urlId("org 1")).toBe("org%201");
  });
  it("tells a short key from a full id", () => {
    expect(isFullId("52634f47")).toBe(false);
    expect(isFullId(art)).toBe(true);
    expect(isFullId("prj_shop")).toBe(true);
    expect(isFullId("eval-org")).toBe(true);
  });
  it("finds the one full id a short key names", () => {
    const other = "art_52634f48aaaaaaaaaaaaaaaaaaaaaaaa";
    expect(fullId("52634f47", [art, other])).toBe(art);
    expect(fullId(art, [art])).toBe(art);
    expect(fullId("5263", [art])).toBeUndefined();
    expect(fullId("52634f4", [art, "art_52634f4bbbbbbbbbbbbbbbbbbbbbbbbb"])).toBeUndefined();
    expect(fullId("prj_shop", ["prj_shop"])).toBe("prj_shop");
    expect(fullId("deadbeef", [art])).toBeUndefined();
  });
  it("rewrites long ids in an address and keeps search words as typed", () => {
    expect(shortenAddress(`/o/eval-org/p/prj_shop/artifacts/${art}`, "")).toBe("/o/eval-org/p/prj_shop/artifacts/52634f47");
    expect(shortenAddress("/o/eval-org/p/prj_shop/jobs", `?source=${src}&kind=sync`)).toBe("/o/eval-org/p/prj_shop/jobs?source=5e616b4f&kind=sync");
    expect(shortenAddress("/o/eval-org/p/prj_shop/ask", `?q=${art}`)).toBeUndefined();
    expect(shortenAddress("/o/eval-org/p/prj_shop/artifacts/52634f47", "")).toBeUndefined();
  });
});
