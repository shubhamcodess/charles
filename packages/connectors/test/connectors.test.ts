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
import { JsonClient, retryDelay } from "../src/http.js";
import { fakeModelSuite } from "@kg/inference";

it("keeps the embedded image and adds cited local OCR for the selected page only", async ({ onTestFinished }) => {
  const workDir = await tmp();
  onTestFinished(() => rm(workDir, { force: true, recursive: true }));
  const models = fakeModelSuite();
  let reads = 0;
  let image = "fixture";
  models.media.ocr = async () => ++reads === 1 ? "Queue to manual review" : "Revised queue";
  const src = source("confluence", { baseUrl: "https://wiki.test", pageId: "42", scopeMode: "single" });
  const fetch = fakeFetch([
    [/content\/42$/, () => ({ id: "42", title: "Pilot", body: { storage: { value: '<p><ac:image><ri:attachment ri:filename="flow.png"/></ac:image></p>' } } })],
    [/child\/comment$/, () => ({ results: [] })],
    [/child\/attachment$/, () => ({ results: [{ id: "31", title: "flow.png", version: { number: 3 }, extensions: { mediaType: "image/png" } }] })],
  ]);
  const context = ctx(src, {
    workDir, media: { processor: models.media, transcriber: models.transcriber, vision: models.vision },
    fetch: async (input, init) => String(input) === "https://wiki.test/download/attachments/42/flow.png?version=3"
        ? new Response(image, { headers: { "content-type": "image/png" } }) : fetch(input, init),
      });
      const events = await collect(new ConfluenceRestConnector(), context);
  const blocks = docs(events)[0]!.blocks;
  expect(blocks[0]?.text).toContain("flow.png");
  expect(blocks.at(-1)).toMatchObject({ headingPath: [...blocks[0]!.headingPath, "flow.png (v3, id 31)"], locator: { path: "page/42/attachment/31/version/3" }, modality: "image", text: "OCR: Queue to manual review" });
  expect(docs(await collect(new ConfluenceRestConnector(), context))[0]?.blocks).toEqual(blocks);
  expect(reads).toBe(1);
  const saved = blocks.at(-1)!;
  const fresh = fakeModelSuite();
  fresh.media.ocr = async () => { reads++; return "Unexpected OCR"; };
  const restored = await collect(new ConfluenceRestConnector(), { ...context,
    media: { ...context.media!, processor: fresh.media },
    priorImages: async () => new Map([[saved.locator!.imageFingerprint!, saved.text]]),
  });
  expect(docs(restored)[0]?.blocks).toEqual(blocks);
  expect(reads).toBe(1);
  image = "changed";
  expect(docs(await collect(new ConfluenceRestConnector(), context))[0]?.blocks.at(-1)?.text).toBe("OCR: Revised queue");
  expect(reads).toBe(2);
});

it("continues offset paging on unknown totals and flags missing Jira security", async () => {
  const connector = new AtlassianMcpConnector("jira", { name: "offset", jiraSearch: { tool: "search", args: { start_at: "{start}" } } }, async () => ({
    async call(_tool, args) {
      const start = Number(args.start_at);
      return { total: -1, issues: Array.from({ length: start ? 1 : 50 }, (_, index) => ({ key: `OPS-${start + index + 1}`, fields: { summary: "Test" } })) };
    },
    async close() {},
  }));
  const events = await collect(connector, ctx(source("jira", { jql: "project = OPS" }, "mcp-oauth")));
  expect(docs(events)).toHaveLength(51);
  expect(docs(events)[50]?.partialFields).toContain("restrictions");
});

it("follows MCP Jira tokens across short overlapping pages", async () => {
  const tokens: unknown[] = [];
  const issue = (key: string) => ({ key, fields: { summary: key } });
  const connector = new AtlassianMcpConnector("jira", { name: "tokens", jiraSearch: { tool: "search", args: { nextPageToken: "{nextPageToken}" } } }, async () => ({
    async call(_tool, args) {
      tokens.push(args.nextPageToken);
      return args.nextPageToken ? { issues: [issue("OPS-1"), issue("OPS-2")], isLast: true } : { issues: [issue("OPS-1")], nextPageToken: "second" };
    },
    async close() {},
  }));
  const events = await collect(connector, ctx(source("jira", { jql: "project = OPS" }, "mcp-oauth")));
  expect(tokens).toEqual([undefined, "second"]);
  expect(docs(events).map((doc) => doc.externalId)).toEqual(["issue:OPS-1", "issue:OPS-2"]);
  expect(events.at(-1)?.type).toBe("cursor");
});

it("streams MCP pages before the next search and never checkpoints a repeated page", async () => {
  let searches = 0;
  let closed = false;
  const connector = new AtlassianMcpConnector("confluence", { name: "stream", confluenceSearch: { tool: "search", args: { start: "{start}" } } }, async () => ({
    async call() {
      searches++;
      return Array.from({ length: 25 }, (_, index) => ({ id: String(index + 1), title: "Page", body: "Document" }));
    },
    async close() { closed = true; },
  }));
  const events = connector.sync(ctx(source("confluence", { space: "OPS" }, "mcp-oauth")), undefined)[Symbol.asyncIterator]();
  for (let index = 0; index < 25; index++) expect((await events.next()).value.type).toBe("document");
  expect(searches).toBe(1);
  await expect(events.next()).rejects.toThrow(/repeated Confluence/);
  expect(closed).toBe(true);
});

it("uses only the selected MCP site and direct page tool, without emitting a bulk cursor", async () => {
  const calls: string[] = [];
  const connector = new AtlassianMcpConnector("confluence", { name: "pilot", resources: { tool: "sites" },
    confluencePage: { tool: "page", args: { cloudId: "{cloudId}", pageId: "{pageId}" } } }, async () => ({
    async call(tool, args) {
      calls.push(tool);
      if (tool === "sites") return [{ id: "wrong", url: "https://ops.test.example" }, { id: "right", url: "https://ops.test" }];
      expect(args).toEqual({ cloudId: "right", pageId: "42" });
      return { id: "42", title: "Pilot", body: "Manual review" };
    },
    async close() {},
  }));
  const root = { scopeMode: "single", pageId: "42", baseUrl: "https://ops.test/wiki" };
  const events = await collect(connector, ctx(source("confluence", root, "mcp-oauth")));
  expect(events).toMatchObject([{ type: "document", doc: { externalId: "page:42" } }]);
  expect(calls).toEqual(["sites", "page"]);
  await expect(collect(connector, ctx(source("confluence", { ...root, baseUrl: "" }, "mcp-oauth")))).rejects.toThrow(/matching Atlassian site/);
  expect(calls).toEqual(["sites", "page", "sites"]);
});

describe("source backoff", () => {
  it("honours server delays over a minute and never repeats a write", async () => {
    const waits: number[] = [];
    let calls = 0;
    const client = new JsonClient({ baseUrl: "https://site.test", headers: {}, sleep: async (ms) => { waits.push(ms); },
      fetch: async () => ++calls === 2 ? Response.json({ ok: true }) : new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
    });
    const start = Date.now();
    const deferred = await client.get("/read").catch((error: unknown) => error);
    expect(deferred).toHaveProperty("notBefore");
    expect(Date.parse((deferred as { notBefore: string }).notBefore)).toBeGreaterThanOrEqual(start + 120_000);
    expect(waits).toEqual([]);
    expect(await client.get("/read")).toEqual({ ok: true });
    await expect(client.post("/write", {})).rejects.toMatchObject({ status: 429 });
    expect(calls).toBe(3);
    expect(retryDelay(new Headers({ "Retry-After": "Thu, 01 Jan 1970 00:02:00 GMT" }), 0)).toBe(120_000);
  });

  it("cancels before a retry", async () => {
    const controller = new AbortController();
    const client = new JsonClient({ baseUrl: "https://site.test", headers: {}, signal: controller.signal,
      fetch: async () => { controller.abort(); return new Response(null, { status: 503 }); },
    });
    await expect(client.get("/read")).rejects.toMatchObject({ name: "AbortError" });
  });
});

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
  it("pages Cloud comments and histories before publication and rejects unstable children", async () => {
    const src = source("jira", { baseUrl: "https://acme.atlassian.net", jql: "project = ORD" });
    const connector = new JiraRestConnector();
    let fault = "";
    const fetch = fakeFetch([
      [/\/search\/jql$/, () => ({ issues: [{ key: "ORD-7", fields: { summary: "Retries", security: null,
        comment: { total: 2, comments: [] } }, changelog: { total: 2, histories: [] } }] })],
      [/\/ORD-7\/comment$/, url => {
        const startAt = Number(url.searchParams.get("startAt"));
        return { startAt, total: fault === "changed" && startAt ? 3 : 2, comments: [startAt
          ? { id: "2", body: "Private detail", visibility: { type: "role" }, author: { displayName: "Hidden" } }
          : { id: "1", body: "Public detail" }] };
      }],
      [/\/ORD-7\/changelog$/, url => {
        const startAt = Number(url.searchParams.get("startAt"));
        return { startAt, total: 2, isLast: startAt === 1, values: [{ id: fault === "duplicate" ? "1" : String(startAt + 1),
          created: "2026-01-01", items: [{ field: "status", toString: startAt ? "Done" : "Open" }] }] };
      }],
    ]);
    const [doc] = docs(await collect(connector, ctx(src, { fetch })));
    expect(doc?.partialFields).toEqual(["comments"]);
    expect(JSON.stringify(doc)).not.toMatch(/Private detail|Hidden/);
    expect(JSON.stringify(doc)).toContain("Public detail");
    expect(doc?.blocks.at(-1)?.text).toMatch(/Open.*\n.*Done|Done.*\n.*Open/);
    fault = "changed";
    await expect(collect(connector, ctx(src, { fetch }))).rejects.toThrow("Incomplete Jira comment");
    fault = "duplicate";
    await expect(collect(connector, ctx(src, { fetch }))).rejects.toThrow("Unstable Jira changelog");
  });
  it("reports truncated Data Center history without calling Cloud child endpoints", async () => {
    const src = source("jira", { baseUrl: "https://jira.test", deployment: "dc", jql: "project = ORD" });
    const fetch = fakeFetch([[/\/search$/, () => ({ total: 1, issues: [{ key: "ORD-7", fields: { summary: "Retries",
      comment: { total: 0, comments: [] } }, changelog: { total: 2, histories: [] } }] })]]);
    const [doc] = docs(await collect(new JiraRestConnector(), ctx(src, { fetch })));
    expect(doc?.partialFields).toEqual(["restrictions", "changelog"]);
  });
  it("reconciles only a complete project-filtered board inventory", async () => {
    const src = source("jira", { baseUrl: "https://jira.test", boardId: "42", projectKey: "OPS", jql: "status = Open" });
    let total = 1;
    const fetch = fakeFetch([[/\/rest\/agile\/1.0\/board\/42\/issue$/, (url) => {
      expect(url.searchParams.get("jql")).toBe("(status = Open) AND project = OPS ORDER BY updated DESC");
      const startAt = Number(url.searchParams.get("startAt"));
      return { total, startAt, issues: startAt ? [] : [{ key: "OPS-1", fields: { summary: "Hold queue" } }] };
    }]]);
    const connector = new JiraRestConnector();
    const events = await collect(connector, ctx(src, { fetch }), JSON.stringify({ updated: "2026-12-12T12:00:00Z" }));
    expect(events).toContainEqual({ type: "inventory", externalIds: ["issue:OPS-1"] });
    total = 2;
    await expect(collect(connector, ctx(src, { fetch }))).rejects.toThrow(/Incomplete Jira inventory/);
  });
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
