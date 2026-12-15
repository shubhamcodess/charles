import { describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { zipSync, strToU8 } from "fflate";
import {
  FolderConnector, GitConnector, GitHubConnector, ConfluenceRestConnector, JiraRestConnector, ExportUploadConnector, AtlassianMcpConnector,
  storageToBlocks, parseCsv, kindForPath, fillArgs, packsFrom, createConnector, mcpServerUrl, type ToolSession,
} from "../src/index.js";
import { collect, ctx, cursorOf, docs, fakeFetch, source, tmp } from "./helpers.js";

describe("folder", () => {
  it("emits only changed files and reports deletions", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "a.md"), "# Alpha\n\nfirst");
    await mkdir(join(dir, "decisions"));
    await writeFile(join(dir, "decisions", "0001-use-kafka.md"), "# Use Kafka\n\nWe decided to use Kafka.");
    await writeFile(join(dir, "skip.bin"), "x");
    const c = new FolderConnector();
    const first = await collect(c, ctx(source("folder", { path: dir }, "local")));
    expect(docs(first).map((d) => [d.externalId, d.kind]).sort()).toEqual([["a.md", "document"], ["decisions/0001-use-kafka.md", "adr"]]);
    await writeFile(join(dir, "a.md"), "# Alpha\n\nsecond");
    await rm(join(dir, "decisions", "0001-use-kafka.md"));
    const second = await collect(c, ctx(source("folder", { path: dir }, "local")), cursorOf(first)!.cursor);
    expect(docs(second).map((d) => d.externalId)).toEqual(["a.md"]);
    expect(second.filter((e) => e.type === "deleted")).toEqual([{ type: "deleted", externalId: "decisions/0001-use-kafka.md" }]);
  });

  it("classifies paths", () => {
    expect(kindForPath("docs/adr/0002-x.md")).toBe("adr");
    expect(kindForPath("design.pdf")).toBe("document");
    expect(kindForPath("arch.drawio")).toBe("diagram");
    expect(kindForPath("Main.java")).toBeUndefined();
  });
});

describe("git", () => {
  it("reads commits with diffs and docs, then only new commits", async () => {
    const repo = await tmp("kg-repo-");
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "Ana", GIT_AUTHOR_EMAIL: "ana@x", GIT_COMMITTER_NAME: "Ana", GIT_COMMITTER_EMAIL: "ana@x" } }).toString();
    git("init", "-q", "-b", "main");
    await writeFile(join(repo, "README.md"), "# Orders\n\nThe orders service.");
    await writeFile(join(repo, "Main.java"), "class Main {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "ORD-1 initial import");
    const c = new GitConnector();
    const context = () => ctx(source("git", { path: repo, repo: "orders" }, "local"), { secret: async () => undefined });
    const first = await collect(c, context());
    const d1 = docs(first);
    expect(d1.map((d) => d.externalId).sort()).toEqual([expect.stringMatching(/^commit:/), "file:orders:README.md"].sort());
    const commit = d1.find((d) => d.kind === "commit")!;
    expect(commit.blocks[0]!.text).toContain("ORD-1 initial import");
    expect(commit.diff).toContain("diff --git a/Main.java b/Main.java");
    expect(commit.repo).toBe("orders");

    await writeFile(join(repo, "Main.java"), "class Main {\n  void run() {}\n}\n");
    git("commit", "-q", "-am", "add run");
    const second = await collect(c, context(), cursorOf(first)!.cursor);
    expect(docs(second).map((d) => d.title)).toEqual(["add run"]);
    expect(await collect(c, context(), cursorOf(second)!.cursor)).toEqual([]);
    const files = [];
    for await (const f of c.sourceFiles(context(), new Set(["java"]))) files.push(f.path);
    expect(files).toEqual(["Main.java"]);
  });
});

describe("github", () => {
  it("reads PRs since the cursor with review threads anchored to code", async () => {
    const pr = (n: number, updated: string) => ({
      number: n, title: `PR ${n}`, body: "## Why\nRetries are flaky.", html_url: `https://github.com/acme/orders/pull/${n}`, state: "closed", user: { login: "ana" },
      created_at: "2026-01-01T00:00:00Z", updated_at: updated, merged_at: "2026-01-02T00:00:00Z", closed_at: null,
      head: { ref: "ORD-7-retries", sha: "h" }, base: { ref: "main", repo: { name: "orders", full_name: "acme/orders" } }, merge_commit_sha: "m1",
    });
    const fetch = fakeFetch([
      [/\/pulls\/\d+\/comments$/, () => [
        { id: 1, body: "Why not exponential?", user: { login: "bo" }, path: "src/Retry.java", line: 12, original_line: 12, commit_id: "c", original_commit_id: "c", created_at: "2026-01-01T01:00:00Z", html_url: "u1" },
        { id: 2, in_reply_to_id: 1, body: "Done.", user: { login: "ana" }, path: "src/Retry.java", line: 12, original_line: 12, commit_id: "c", original_commit_id: "c", created_at: "2026-01-01T02:00:00Z", html_url: "u2" },
      ]],
      [/\/issues\/\d+\/comments$/, () => []],
      [/\/pulls\/\d+\/reviews$/, () => [{ id: 9, body: "LGTM", state: "APPROVED", user: { login: "bo" }, submitted_at: "2026-01-01T03:00:00Z", html_url: "r" }]],
      [/\/pulls\/\d+\/commits$/, () => [{ sha: "c" }]],
      [/\/pulls$/, () => [pr(2, "2026-02-01T00:00:00Z"), pr(1, "2026-01-05T00:00:00Z")]],
    ]);
    const c = new GitHubConnector();
    const events = await collect(c, ctx(source("github", { owner: "acme", repos: "orders" }), { fetch }), JSON.stringify({ orders: "2026-01-10T00:00:00Z" }));
    const d = docs(events);
    expect(d.map((x) => x.externalId)).toEqual(["pr:orders#2", "pr:orders#2/thread:1"]);
    expect(d[0]!.references).toContainEqual({ type: "artifact", externalId: "commit:c", sourceKind: "git" });
    expect(d[1]!.blocks[0]!.locator).toMatchObject({ path: "src/Retry.java", lineEnd: 12 });
    expect(d[1]!.blocks[0]!.text).toContain("ana: Done.");
    expect(JSON.parse(cursorOf(events)!.cursor)).toEqual({ orders: "2026-02-01T00:00:00Z" });
  });
});

describe("confluence", () => {
  it("converts storage format with code, Jira and page links", () => {
    const { blocks, references } = storageToBlocks(
      '<h1>Retry policy</h1><p>See <ac:link><ri:page ri:content-title="Kafka setup"/></ac:link> and <ac:structured-macro ac:name="jira"><ac:parameter ac:name="key">ORD-9</ac:parameter></ac:structured-macro>.</p><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[retry.max=3]]></ac:plain-text-body></ac:structured-macro>',
    );
    expect(blocks.map((b) => b.text).join("\n")).toContain("retry.max=3");
    expect(blocks[0]!.headingPath).toEqual(["Retry policy"]);
    expect(references).toHaveLength(2);
    expect(references).toEqual(expect.arrayContaining([{ type: "artifact", externalId: "title:Kafka setup", sourceKind: "confluence" }, { type: "ticket", key: "ORD-9" }]));
  });

  it("syncs pages by CQL with comments, restrictions and an inventory", async () => {
    const seen: string[] = [];
    const fetch = fakeFetch([
      [/\/child\/comment$/, () => ({ results: [{ id: "c1", body: { storage: { value: "<p>Agreed.</p>" } }, version: { when: "2026-03-02T00:00:00Z", by: { displayName: "Bo" } } }] })],
      [/\/content\/search$/, (u) => u.searchParams.get("expand")
        ? { results: [{ id: "42", title: "Retry design", body: { storage: { value: "<h2>Decision</h2><p>Use backoff.</p>" } }, version: { number: 3, when: "2026-03-01T00:00:00Z", by: { displayName: "Ana" } }, space: { key: "ENG" }, restrictions: { read: { restrictions: { group: { results: [{ name: "eng" }] } } } }, _links: { webui: "/spaces/ENG/pages/42" } }] }
        : { results: [{ id: "42" }, { id: "43" }] }],
    ], seen);
    const events = await collect(new ConfluenceRestConnector(), ctx(source("confluence", { baseUrl: "https://acme.atlassian.net/wiki", space: "ENG" }), { fetch }));
    const d = docs(events)[0]!;
    expect(d.externalId).toBe("page:42");
    expect(d.acl).toEqual(["group:eng"]);
    expect(d.url).toBe("https://acme.atlassian.net/wiki/spaces/ENG/pages/42");
    expect(d.blocks.map((b) => b.text)).toEqual(["Use backoff.", "Bo: Agreed."]);
    expect(events).toContainEqual({ type: "inventory", externalIds: ["page:42", "page:43"] });
    expect(new URL(seen[0]!, "http://x").searchParams.get("cql")).toContain('space = "ENG"');
  });
});

describe("jira", () => {
  it("reads issues with comments and changelog on Cloud", async () => {
    const seen: string[] = [];
    const fetch = fakeFetch([[/\/search\/jql$/, () => ({
      issues: [{
        key: "ORD-7", fields: {
          summary: "Retries are flaky", description: "h2. Context\nWe see timeouts.\n{code}retry.max=3{code}", status: { name: "Done" }, resolution: { name: "Fixed" }, resolutiondate: "2026-01-03T00:00:00.000+0000",
          created: "2026-01-01T00:00:00.000+0000", updated: "2026-01-04T00:00:00.000+0000", reporter: { displayName: "Ana" }, issuelinks: [{ outwardIssue: { key: "ORD-6" } }],
          comment: { comments: [{ id: "1", body: "We decided on backoff.", author: { displayName: "Bo" }, created: "2026-01-02T00:00:00.000+0000" }], total: 1 },
        },
        changelog: { histories: [{ created: "2026-01-03T00:00:00.000+0000", author: { displayName: "Bo" }, items: [{ field: "status", fromString: "In Progress", toString: "Done" }] }] },
      }],
    })]], seen);
    const events = await collect(new JiraRestConnector(), ctx(source("jira", { baseUrl: "https://acme.atlassian.net", jql: "project = ORD" }), { fetch }), JSON.stringify({ updated: "2026-01-02T00:00:00.000Z" }));
    const d = docs(events)[0]!;
    expect(d.externalId).toBe("issue:ORD-7");
    expect(d.blocks.map((b) => b.headingPath[0] ?? "")).toEqual(["", "Description", "Comments", "Timeline"]);
    expect(d.blocks[1]!.headingPath).toEqual(["Description", "Context"]);
    expect(d.blocks.find((b) => b.headingPath[0] === "Timeline")!.text).toContain("status In Progress → Done");
    expect(d.references).toEqual([{ type: "ticket", key: "ORD-6" }]);
    expect(new URL(seen[0]!, "http://x").searchParams.get("jql")).toContain('updated >= "2026-01-01"');
    expect(events.some((e) => e.type === "entities")).toBe(true);
  });
});

describe("export upload", () => {
  it("reads a Confluence HTML export zip and keeps page ids", async () => {
    const dir = await tmp();
    const page = '<html><head><title>ENG : Retry design</title></head><body><div id="breadcrumb-section"><a>ENG</a><a>Design</a><a>Retry design</a></div><div id="main-content" class="wiki-content"><h2>Decision</h2><p>Use backoff.</p></div><div id="footer"></div></body></html>';
    await writeFile(join(dir, "export.zip"), zipSync({ "ENG/index.html": strToU8("<html></html>"), "ENG/Retry-design_42.html": strToU8(page) }));
    const c = new ExportUploadConnector("confluence");
    const context = ctx(source("confluence", { path: join(dir, "export.zip"), baseUrl: "https://wiki.acme.com" }, "export-upload"));
    const events = await collect(c, context);
    const d = docs(events)[0]!;
    expect([d.externalId, d.title, d.blocks[0]!.text]).toEqual(["page:42", "Retry design", "Use backoff."]);
    expect(d.metadata?.breadcrumbs).toEqual(["ENG", "Design"]);
    expect(await collect(c, context, cursorOf(events)!.cursor)).toEqual([]);
  });

  it("reads a Jira CSV export with quoted multi-line cells and comments", async () => {
    const dir = await tmp();
    const csv = 'Issue key,Summary,Description,Status,Created,Comment,Comment\nORD-1,"Retry, again","line one\nline two",Done,2026-01-01,"2026-01-02;Bo;Agreed",""\n';
    expect(parseCsv(csv)[1]![2]).toBe("line one\nline two");
    await writeFile(join(dir, "jira.csv"), csv);
    const events = await collect(new ExportUploadConnector("jira"), ctx(source("jira", { path: join(dir, "jira.csv") }, "export-upload")));
    const d = docs(events)[0]!;
    expect(d.externalId).toBe("issue:ORD-1");
    expect(d.partialFields).toEqual(["changelog"]);
    expect(d.blocks.some((b) => b.text === "Bo: Agreed")).toBe(true);
  });
});

describe("MCP route", () => {
  it("drives the server's tools through the pack's tool map and marks partial fields", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const session: ToolSession = {
      async call(tool, args) {
        calls.push([tool, args]);
        if (tool === "res") return [{ id: "cloud-1", url: "https://acme.atlassian.net" }];
        if (tool === "search") return { results: [{ id: "42", title: "Retry design" }] };
        if (tool === "page") return { id: "42", title: "Retry design", body: "## Decision\nUse backoff.", version: { number: 2, when: "2026-03-01T00:00:00Z" } };
        return [];
      },
      async listTools() { return []; },
      async close() {},
    };
    const c = new AtlassianMcpConnector("confluence", { name: "t", resources: { tool: "res" }, confluenceSearch: { tool: "search", args: { cloudId: "{cloudId}", cql: "{cql}" } }, confluencePage: { tool: "page", args: { cloudId: "{cloudId}", pageId: "{pageId}" } } }, async () => session);
    const events = await collect(c, ctx(source("confluence", { space: "ENG", baseUrl: "https://acme.atlassian.net/wiki" }, "mcp-oauth")));
    const d = docs(events)[0]!;
    expect(d.blocks.map((b) => b.text)).toEqual(["Use backoff."]);
    expect(d.partialFields).toEqual(["restrictions", "comments"]);
    expect(calls[2]).toEqual(["page", { cloudId: "cloud-1", pageId: "42" }]);
    expect(fillArgs({ n: "{limit}", q: "x {cql}" }, { limit: 5, cql: "a" })).toEqual({ n: 5, q: "x a" });
  });

  it("reads the MCP server address from root.mcpUrl, or root.url as older sources set it", () => {
    expect(mcpServerUrl({ mcpUrl: "https://mcp.example/v1/sse" })).toBe("https://mcp.example/v1/sse");
    expect(mcpServerUrl({ url: "https://old.example/sse" })).toBe("https://old.example/sse");
    expect(mcpServerUrl({ mcpUrl: "https://a", url: "https://b" })).toBe("https://a");
    expect(mcpServerUrl({ mcpUrl: "" })).toBeUndefined();
  });

  it("picks connectors by route", () => {
    const packs = packsFrom([{ kind: "atlassian-mcp", name: "rovo", tools: { jiraSearch: { tool: "s", args: {} } } }]);
    expect(createConnector(source("jira", { jql: "x" }, "mcp-oauth"), packs)).toBeInstanceOf(AtlassianMcpConnector);
    expect(createConnector(source("jira", { jql: "x" }, "export-upload"), packs)).toBeInstanceOf(ExportUploadConnector);
    expect(createConnector(source("jira", { jql: "x" }), packs)).toBeInstanceOf(JiraRestConnector);
  });
});
