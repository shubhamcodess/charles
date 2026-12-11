import { ConfluenceRestConnector, GitConnector, GitHubConnector, JiraRestConnector, type CanonicalDocument } from "@kg/connectors";
import type { CorpusSourceSpec, PublicCorpusOptions } from "./public-corpus.js";

/**
 * The Phase 0 public corpus: Apache Kafka's code and commits, its KIPs (Confluence), its Jira
 * project and its pull requests, read anonymously through the product's own connectors. GitHub
 * allows few anonymous calls, so pull requests want a read-only token (KG_GITHUB_TOKEN).
 */
export const KAFKA = {
  repoUrl: "https://github.com/apache/kafka.git",
  confluenceUrl: "https://cwiki.apache.org/confluence",
  space: "KAFKA",
  jiraUrl: "https://issues.apache.org/jira",
  jiraProject: "KAFKA",
  githubOwner: "apache",
  githubRepo: "kafka",
} as const;

export interface KafkaImportOptions {
  /** A local clone of apache/kafka; without it the importer clones a mirror into the work dir. */
  repoPath?: string;
  /** Issues, pull requests and commits older than this are left out (KIPs are all kept). ISO date. */
  since: string;
  maxKips: number;
  maxIssues: number;
  maxPulls: number;
  maxCommits: number;
  /** Also index methods, not only classes (many more names). */
  methods: boolean;
  githubToken?: string;
  /** Leave sources out, e.g. ["pulls"] when there is no token. */
  skip?: Array<"code" | "kips" | "issues" | "pulls">;
  urls?: Partial<Pick<typeof KAFKA, "repoUrl" | "confluenceUrl" | "jiraUrl">> & { githubApi?: string };
}

export const KIP_TITLE = /^KIP-(\d+)\b/i;

/** "KIP-500: Replace ZooKeeper…" → "KIP-500"; other pages keep their page id. */
export function kipId(doc: CanonicalDocument): string | undefined {
  const m = KIP_TITLE.exec(doc.title.trim());
  return m ? `KIP-${m[1]}` : undefined;
}

const afterSince = (since: string) => (doc: CanonicalDocument) => {
  const when = doc.updatedAt ?? doc.createdAt;
  return !when || when >= since;
};

export function kafkaSources(o: KafkaImportOptions): CorpusSourceSpec[] {
  const skip = new Set(o.skip ?? []);
  const urls = { ...KAFKA, ...o.urls };
  const since = new Date(o.since).toISOString();
  const specs: CorpusSourceSpec[] = [];
  if (!skip.has("code")) {
    specs.push({
      id: "code", kind: "git", name: "apache/kafka", connector: new GitConnector(),
      root: { ...(o.repoPath ? { path: o.repoPath } : { url: urls.repoUrl }), repo: "kafka", branch: "trunk", maxCommits: String(o.maxCommits) },
      limit: Number.POSITIVE_INFINITY,
      // Commits since the cut-off; documentation files in the tree at head are always kept.
      keep: (d) => d.kind !== "commit" || afterSince(since)(d),
      idOf: (d) => (d.kind === "commit" && d.commit ? `commit:${d.commit.slice(0, 12)}` : d.externalId.replace(/^file:kafka:/, "file:")),
      code: { extensions: ["java", "scala"], methods: o.methods },
    });
  }
  if (!skip.has("kips")) {
    specs.push({
      id: "kips", kind: "confluence", name: "Kafka Improvement Proposals", connector: new ConfluenceRestConnector(),
      root: { baseUrl: urls.confluenceUrl, space: KAFKA.space, cql: 'title ~ "KIP"', deployment: "datacenter" },
      limit: o.maxKips,
      keep: (d) => !!kipId(d),
      idOf: kipId,
    });
  }
  if (!skip.has("issues")) {
    specs.push({
      id: "jira", kind: "jira", name: "KAFKA Jira", connector: new JiraRestConnector(),
      root: { baseUrl: urls.jiraUrl, jql: `project = ${KAFKA.jiraProject}`, deployment: "datacenter" },
      cursor: JSON.stringify({ updated: since }),
      limit: o.maxIssues,
      idOf: (d) => (typeof d.metadata?.key === "string" ? d.metadata.key : undefined),
    });
  }
  if (!skip.has("pulls")) {
    specs.push({
      id: "github", kind: "github", name: "apache/kafka pull requests", connector: new GitHubConnector(),
      root: { owner: KAFKA.githubOwner, repos: KAFKA.githubRepo, ...(urls.githubApi ? { apiUrl: urls.githubApi } : {}) },
      ...(o.githubToken ? { secret: o.githubToken } : {}),
      cursor: JSON.stringify({ [KAFKA.githubRepo]: since }),
      limit: o.maxPulls,
      // "pr:kafka#123" → "PR-123", review threads "PR-123/thread:456".
      idOf: (d) => d.externalId.replace(/^pr:kafka#(\d+)/, "PR-$1"),
    });
  }
  return specs;
}

export function kafkaCorpus(o: KafkaImportOptions, base: Pick<PublicCorpusOptions, "fetch" | "workDir" | "at" | "log">): PublicCorpusOptions {
  return {
    ...base,
    name: "kafka",
    description: `Apache Kafka: code and commits, KIPs, KAFKA Jira and pull requests since ${o.since.slice(0, 10)}.`,
    sources: kafkaSources(o),
  };
}
