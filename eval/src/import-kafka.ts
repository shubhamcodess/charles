/**
 * Import the Apache Kafka public corpus for the evaluation harness:
 *
 *   pnpm import:kafka [--out eval/corpora/kafka] [--repo ~/src/kafka] [--since 2023-01-01]
 *                     [--kips 2000] [--issues 3000] [--pulls 1000] [--commits 3000] [--methods]
 *                     [--skip code,kips,issues,pulls] [--work <dir>]
 *
 * Reads KG_GITHUB_TOKEN (read-only, public repositories) for pull requests; without it pull requests
 * are skipped, because GitHub allows 60 anonymous calls an hour. Writes estate.json and import.json
 * (both kept out of git) and an empty golden.json for the hand-written questions if there is none.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { importPublicCorpus, politeFetch, writePublicCorpus } from "./public-corpus.js";
import { kafkaCorpus, type KafkaImportOptions } from "./kafka.js";

const { values } = parseArgs({
  options: {
    out: { type: "string", default: "eval/corpora/kafka" },
    repo: { type: "string" },
    since: { type: "string" },
    kips: { type: "string", default: "2000" },
    issues: { type: "string", default: "3000" },
    pulls: { type: "string", default: "1000" },
    commits: { type: "string", default: "3000" },
    methods: { type: "boolean", default: false },
    skip: { type: "string" },
    work: { type: "string" },
    gap: { type: "string", default: "250" },
  },
});

const sinceDefault = new Date(Date.now() - 2 * 365 * 86_400_000).toISOString().slice(0, 10);
const skip = new Set((values.skip ?? "").split(",").map((s) => s.trim()).filter(Boolean) as NonNullable<KafkaImportOptions["skip"]>);
const githubToken = process.env.KG_GITHUB_TOKEN || undefined;
if (!githubToken && !skip.has("pulls")) {
  console.error("KG_GITHUB_TOKEN is not set: skipping pull requests (GitHub allows 60 anonymous calls an hour).");
  skip.add("pulls");
}

const opts: KafkaImportOptions = {
  ...(values.repo ? { repoPath: resolve(values.repo) } : {}),
  since: values.since ?? sinceDefault,
  maxKips: Number(values.kips),
  maxIssues: Number(values.issues),
  maxPulls: Number(values.pulls),
  maxCommits: Number(values.commits),
  methods: values.methods,
  skip: [...skip],
  ...(githubToken ? { githubToken } : {}),
};

const log = {
  info: (msg: string, data?: Record<string, unknown>) => console.error(msg, data ? JSON.stringify(data) : ""),
  warn: (msg: string, data?: Record<string, unknown>) => console.error(`warning: ${msg}`, data ? JSON.stringify(data) : ""),
};

const workDir = values.work ?? join(process.env.KG_DATA_DIR ?? join(homedir(), ".knowledge-layer"), "corpus-import", "kafka");
const { estate, report } = await importPublicCorpus(kafkaCorpus(opts, { fetch: politeFetch(fetch, Number(values.gap)), workDir, log }));
await writePublicCorpus(values.out, estate, report);
for (const s of report.sources) {
  console.log(`${s.id.padEnd(7)} ${String(s.documents).padStart(6)} documents${s.symbols !== undefined ? `, ${s.symbols} symbols` : ""}  ${s.stopped}${s.error ? `: ${s.error}` : ""}`);
}
console.log(`wrote ${values.out}: ${report.documents} documents, ${report.tickets} tickets, ${report.symbols} symbols`);
if (report.sources.some((s) => s.stopped === "error")) process.exitCode = 1;
