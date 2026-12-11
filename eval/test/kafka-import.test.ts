import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { fakeModelSuite } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { confluenceScopeCql } from "@kg/connectors";
import { buildEstate, importPublicCorpus, kafkaCorpus, loadCorpus, writePublicCorpus, type KafkaImportOptions } from "../src/index.js";

// The cloud build cannot reach cwiki.apache.org, issues.apache.org or GitHub's API, so these are
// samples written by hand in each API's response shape (not recordings), plus a small local git repo.
const NOW = Date.parse("2026-12-01T00:00:00Z");
const CONF = "https://wiki.test/confluence";
const JIRA = "https://jira.test/jira";
const GH = "https://gh.test";

const page = (id: string, title: string, when: string, html: string) => ({
  id, title, type: "page", space: { key: "KAFKA" }, body: { storage: { value: html } },
  version: { number: 3, when, by: { displayName: "A. Author" } }, history: { createdDate: when, createdBy: { displayName: "A. Author" } },
  ancestors: [{ id: "1", title: "Kafka Improvement Proposals" }], metadata: { labels: { results: [] } }, _links: { webui: `/display/KAFKA/${id}` },
});
const PAGES = [
  page("101", "KIP-900: Example metadata quorum", "2026-10-01T10:00:00.000Z",
    "<h2>Motivation</h2><p>Brokers keep metadata in an external store today.</p><h2>Proposed Changes</h2><p>Keep metadata in a replicated log owned by the controllers.</p><h2>Status</h2><p>Accepted</p>"),
  page("102", "Kafka Improvement Proposals", "2026-11-01T10:00:00.000Z", "<p>Index of all proposals.</p>"),
  page("103", "KIP-901 - Example consumer protocol", "2026-09-01T10:00:00.000Z",
    "<h2>Motivation</h2><p>Rebalances stop every consumer in the group.</p><h2>Rejected Alternatives</h2><p>Keeping the client-side assignor only.</p>"),
];

const issue = (key: string, summary: string, updated: string) => ({
  key, fields: {
    summary, description: `Steps to reproduce for ${key}.`, issuetype: { name: "Bug" }, status: { name: "Resolved" }, resolution: { name: "Fixed" },
    created: "2026-08-01T10:00:00.000+0000", updated, reporter: { displayName: "R. Porter" }, assignee: null, components: [{ name: "clients" }],
    labels: [], fixVersions: [{ name: "4.2.0" }], issuelinks: [],
    comment: { comments: [{ id: "c1", body: "Fixed by the linked pull request.", author: { displayName: "C. Mitter" }, created: updated }], total: 1 },
  },
  changelog: { histories: [] },
});

const pull = (n: number, title: string, updated: string) => ({
  number: n, title, body: `Implements part of KIP-901.\n\n## Testing\nUnit tests.`, html_url: `https://github.test/apache/kafka/pull/${n}`, state: "closed",
  user: { login: "dev1" }, created_at: "2026-09-10T10:00:00Z", updated_at: updated, merged_at: updated, closed_at: updated,
  head: { ref: `kip-901-${n}`, sha: `h${n}` }, base: { ref: "trunk", repo: { name: "kafka", full_name: "apache/kafka" } }, merge_commit_sha: `m${n}`,
});

function sampleFetch(seen: string[]): typeof fetch {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    seen.push(url.origin + url.pathname + url.search);
    const p = url.pathname;
    if (url.origin + p === `${CONF}/rest/api/content/search`) {
      const start = Number(url.searchParams.get("start") ?? 0);
      return json({ results: start === 0 ? PAGES : [], size: PAGES.length });
    }
    if (p.startsWith("/confluence/rest/api/content/") && p.endsWith("/child/comment")) {
      return json({ results: p.includes("/101/") ? [{ id: "9", body: { storage: { value: "<p>Should the controllers run apart from brokers?</p>" } }, version: { when: "2026-10-02T10:00:00.000Z", by: { displayName: "Q. Asker" } } }] : [] });
    }
    if (url.origin + p === `${JIRA}/rest/api/2/search`) {
      return json({ issues: [issue("KAFKA-19001", "Consumer stalls after a rebalance", "2026-11-20T10:00:00.000+0000"), issue("KAFKA-19002", "Controller log grows without bound", "2026-11-10T10:00:00.000+0000")], total: 2 });
    }
    if (url.origin === GH) {
      if (p === "/repos/apache/kafka/pulls") {
        return json([pull(20002, "KIP-901: new heartbeat path", "2026-11-25T10:00:00Z"), pull(20001, "Old cleanup", "2025-01-01T10:00:00Z")]);
      }
      if (p === "/repos/apache/kafka/pulls/20002/reviews") return json([{ id: 1, body: "Looks right, one question on the timeout.", state: "APPROVED", user: { login: "rev1" }, submitted_at: "2026-11-24T10:00:00Z", html_url: "x" }]);
      if (p === "/repos/apache/kafka/pulls/20002/comments") {
        return json([{ id: 5, body: "Why 45 seconds here?", user: { login: "rev1" }, path: "clients/src/main/java/org/apache/kafka/clients/Heartbeat.java", line: 12, original_line: 12, commit_id: "h20002", original_commit_id: "h20002", created_at: "2026-11-23T10:00:00Z", html_url: "y", diff_hunk: "@@" }]);
      }
      if (/\/(issues\/\d+\/comments|pulls\/\d+\/commits)$/.test(p)) return json([]);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const run = promisify(execFile);

async function sampleRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kg-kafka-repo-"));
  const git = (args: string[], date?: string) =>
    run("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.test", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.test", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) } });
  await git(["init", "-q", "-b", "trunk"]);
  const src = join(dir, "clients/src/main/java/org/apache/kafka/clients");
  await mkdir(src, { recursive: true });
  await writeFile(join(src, "Heartbeat.java"), "package org.apache.kafka.clients;\n\npublic class Heartbeat {\n    public void poll(long now) {\n    }\n}\n");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "Add heartbeat"], "2024-01-01T10:00:00Z");
  await mkdir(join(dir, "docs"), { recursive: true });
  await writeFile(join(dir, "docs/upgrade.md"), "# Upgrading\n\nRoll the controllers first.\n");
  await writeFile(join(src, "Heartbeat.java"), "package org.apache.kafka.clients;\n\npublic class Heartbeat {\n    public void poll(long now) {\n    }\n\n    public long timeoutMs() {\n        return 45000;\n    }\n}\n");
  await git(["add", "."]);
  await git(["commit", "-q", "-m", "KAFKA-19001: Add heartbeat timeout\n\nThe timeout follows KIP-901."], "2026-11-15T10:00:00Z");
  return dir;
}

const options = (repoPath: string, extra: Partial<KafkaImportOptions> = {}): KafkaImportOptions => ({
  repoPath, since: "2026-01-01", maxKips: 10, maxIssues: 10, maxPulls: 10, maxCommits: 50, methods: true, githubToken: "t",
  urls: { confluenceUrl: CONF, jiraUrl: JIRA, githubApi: GH }, ...extra,
});

describe("Kafka public corpus importer", () => {
  it("reads code, KIPs, Jira and pull requests through the connectors into an estate the harness loads", async () => {
    const seen: string[] = [];
    const repo = await sampleRepo();
    const work = await mkdtemp(join(tmpdir(), "kg-kafka-work-"));
    const { estate, report } = await importPublicCorpus(kafkaCorpus(options(repo), { fetch: sampleFetch(seen), workDir: work, at: NOW }));

    expect(report.sources.map((s) => [s.id, s.stopped])).toEqual([["code", "end"], ["kips", "end"], ["jira", "end"], ["github", "end"]]);
    const ids = estate.documents.map((d) => d.id);
    // KIPs by number, the index page left out; Jira by key; PRs by number, with their review thread.
    expect(ids).toEqual(expect.arrayContaining(["KIP-900", "KIP-901", "KAFKA-19001", "KAFKA-19002", "PR-20002", "PR-20002/thread:5", "file:docs/upgrade.md"]));
    expect(ids.some((i) => /Kafka Improvement Proposals/.test(i))).toBe(false);
    // Only changes since the cut-off: the 2024 commit and the 2025 PR are left out.
    expect(estate.documents.filter((d) => d.kind === "commit").map((d) => d.title)).toEqual(["KAFKA-19001: Add heartbeat timeout"]);
    expect(ids).not.toContain("PR-20001");
    const param = (part: string, name: string) => new URL(seen.find((u) => u.includes(part))!).searchParams.get(name);
    expect(param("/rest/api/2/search", "jql")).toBe('(project = KAFKA) AND updated >= "2025-12-31" ORDER BY updated DESC');
    expect(param("/content/search", "cql")).toBe('type = page and space = "KAFKA" and (title ~ "KIP") order by lastmodified desc');

    const kip = estate.documents.find((d) => d.id === "KIP-900")!;
    expect(kip).toMatchObject({ kind: "page", source: "kips", at: "2026-10-01T10:00:00.000Z", daysAgo: 61 });
    expect(kip.sections.map((s) => s.heading)).toEqual(expect.arrayContaining(["Motivation", "Proposed Changes", "Status"]));
    expect(kip.sections.some((s) => /controllers run apart/.test(s.text))).toBe(true);
    expect(estate.documents.find((d) => d.id === "KAFKA-19001")).toMatchObject({ kind: "issue", key: "KAFKA-19001" });
    expect(estate.tickets).toEqual([{ key: "KAFKA-19001", name: "Consumer stalls after a rebalance" }, { key: "KAFKA-19002", name: "Controller log grows without bound" }]);
    const commit = estate.documents.find((d) => d.kind === "commit")!;
    expect(commit.diff).toContain("timeoutMs");
    expect(estate.symbols!.map((s) => `${s.kind} ${s.fqn}${s.member ? `.${s.member}(${s.params})` : ""}`).sort()).toEqual([
      "class org.apache.kafka.clients.Heartbeat", "method org.apache.kafka.clients.Heartbeat.poll(long)", "method org.apache.kafka.clients.Heartbeat.timeoutMs()",
    ]);

    // Written out, loaded and ingested by the harness through the real pipeline.
    const out = join(work, "corpus");
    await writePublicCorpus(out, estate, report);
    await writeFile(join(out, "golden.json"), JSON.stringify({ corpus: "kafka", questions: [{ id: "q1", question: "Where does cluster metadata live?", relevant: { "KIP-900": 2 } }] }));
    await writePublicCorpus(out, estate, report); // a second import keeps the hand-written questions
    const { estate: loaded, golden } = await loadCorpus(out);
    expect(golden.questions).toHaveLength(1);
    expect(JSON.parse(await readFile(join(out, "import.json"), "utf8")).documents).toBe(estate.documents.length);
    const store = new MemoryStore();
    const artifacts = await buildEstate(store, fakeModelSuite(64).embedder, loaded, "kafka", NOW);
    expect(artifacts.size).toBe(estate.documents.length);
    const art = await store.getArtifact(artifacts.get("KIP-900")!);
    expect(art?.updatedAt).toBe("2026-10-01T10:00:00.000Z");
  });

  it("keeps going when a source is out of reach and stops a source at its limit", async () => {
    const repo = await sampleRepo();
    const blocked: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(CONF)) return new Response("forbidden", { status: 403 });
      return sampleFetch([])(input);
    }) as typeof fetch;
    const { estate, report } = await importPublicCorpus(kafkaCorpus(options(repo, { maxIssues: 1, skip: ["code"] }), { fetch: blocked, workDir: await mkdtemp(join(tmpdir(), "kg-kafka-work-")), at: NOW }));
    const by = Object.fromEntries(report.sources.map((s) => [s.id, s]));
    expect(by.kips).toMatchObject({ stopped: "error", documents: 0 });
    expect(by.kips!.error).toContain("403");
    expect(by.jira).toMatchObject({ stopped: "limit", documents: 1 });
    expect(by.github).toMatchObject({ stopped: "end" });
    expect(by.code).toBeUndefined();
    expect(estate.documents.map((d) => d.id)).toContain("KAFKA-19001");
  });

  it("narrows a Confluence scope with extra CQL and never widens it", () => {
    expect(confluenceScopeCql({ space: "KAFKA", cql: 'title ~ "KIP"' })).toBe('type = page and space = "KAFKA" and (title ~ "KIP")');
    expect(() => confluenceScopeCql({ cql: 'title ~ "KIP"' })).toThrow(/needs root.space/);
  });
});
