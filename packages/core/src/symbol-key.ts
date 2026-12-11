import type { CodeKind } from "./model.js";

/**
 * Symbol keys are the stable bridge to code-graph nodes.
 *
 * Code-graph node ids look like `{jobId}::{kind}::{fqn}[::{member}({erased params})]` and change on
 * every scan because they carry the scan job id. A symbol key drops the job id and adds the repo:
 * `{repo}::{kind}::{fqn}[::{member}({params})]`. It can be computed from a node id without a network call.
 */
export interface SymbolKey {
  repo: string;
  kind: string;
  fqn: string;
  member?: string;
  params?: string;
}

const MEMBER_RE = /^(?<name>[^()]+)\((?<params>.*)\)$/;

export function formatSymbolKey(k: SymbolKey): string {
  const base = `${k.repo}::${k.kind}::${k.fqn}`;
  if (!k.member) return base;
  return `${base}::${k.member}(${k.params ?? ""})`;
}

export function parseSymbolKey(key: string): SymbolKey {
  const parts = key.split("::");
  if (parts.length < 3) throw new Error(`Not a symbol key: ${key}`);
  const [repo, kind, fqn, ...rest] = parts as [string, string, string, ...string[]];
  if (rest.length === 0) return { repo, kind, fqn };
  const m = MEMBER_RE.exec(rest.join("::"));
  if (!m?.groups) return { repo, kind, fqn, member: rest.join("::") };
  return { repo, kind, fqn, member: m.groups.name!, params: m.groups.params! };
}

/**
 * Turn a code-graph node id into a symbol key. The node id's first segment is the scan job id.
 * If the id already looks like a symbol key for `repo`, it is returned unchanged.
 */
export function symbolKeyFromNodeId(nodeId: string, repo: string): string {
  if (nodeId.startsWith(`${repo}::`)) return nodeId;
  const idx = nodeId.indexOf("::");
  if (idx < 0) throw new Error(`Not a code-graph node id: ${nodeId}`);
  return `${repo}::${nodeId.slice(idx + 2)}`;
}

/** Map a code-graph kind label onto our CodeKind. Unknown kinds are kept as "class" only when FQN-like. */
export function toCodeKind(kind: string): CodeKind {
  const k = kind.toLowerCase();
  if (k.includes("method") || k === "function") return "method";
  if (k.includes("endpoint") || k === "route") return "endpoint";
  if (k.includes("config")) return "config-key";
  if (k.includes("topic")) return "topic";
  if (k.includes("service")) return "service";
  if (k.includes("interface")) return "interface";
  if (k.includes("enum")) return "enum";
  if (k === "file") return "file";
  return "class";
}

/** The parent class symbol key of a member key (structural spread uses this). */
export function parentSymbolKey(key: string): string | undefined {
  const k = parseSymbolKey(key);
  if (!k.member) return undefined;
  return formatSymbolKey({ repo: k.repo, kind: "class", fqn: k.fqn });
}

/** Repository name used in symbol keys: the last path segment of its URL without `.git`. */
export function repoNameFromUrl(repoUrl: string): string {
  return repoUrl.replace(/\/+$/, "").split(/[/:]/).pop()!.replace(/\.git$/, "");
}
