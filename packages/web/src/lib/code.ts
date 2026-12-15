import { codeGraphUiUrl } from "./format";

/** A piece of code as the API names it: its symbol key, short name and where it sits. */
export interface CodeMention {
  symbolKey: string;
  name: string;
  kind: string;
  repo: string;
  path?: string;
  line?: number;
  exists: boolean;
}

export interface Pairing { url: string; remoteProjectId?: string }

export const CODE_KINDS: Array<{ id: string; label: string }> = [
  { id: "class", label: "Class" },
  { id: "interface", label: "Interface" },
  { id: "enum", label: "Enum" },
  { id: "method", label: "Method" },
  { id: "endpoint", label: "Endpoint" },
  { id: "config-key", label: "Config key" },
  { id: "topic", label: "Topic" },
  { id: "service", label: "Service" },
  { id: "file", label: "File" },
];

export const codeKindLabel = (k: string) => CODE_KINDS.find((x) => x.id === k)?.label ?? k;

/**
 * The node's page in the paired code graph's UI, opened by symbol key (D-023, D-101):
 * `<origin>/node?key=<symbol key>`, with `project` when the pairing names a code-graph project.
 * Undefined when the project is not paired or the address is not http(s).
 */
export function codeGraphNodeUrl(pairing: Pairing | null | undefined, symbolKey: string): string | undefined {
  const ui = pairing ? codeGraphUiUrl(pairing.url) : undefined;
  if (!ui) return undefined;
  const q = new URLSearchParams();
  if (pairing!.remoteProjectId) q.set("project", pairing!.remoteProjectId);
  q.set("key", symbolKey);
  return `${ui}node?${q}`;
}

/** This app's view of a piece of code, inside a project. */
export const codeViewPath = (base: string, symbolKey: string) => `${base}/code?key=${encodeURIComponent(symbolKey)}`;

/**
 * The stable address of the code view, with no organization in it, so another app can link here:
 * `/code?key=<symbol key>&project=<project id>`. `codeProject=<code-graph project id>` works in place
 * of `project` for the operator, and finds the project paired with it.
 */
export function stableCodeAddress(origin: string, projectId: string, symbolKey: string): string {
  const q = new URLSearchParams({ key: symbolKey, project: projectId });
  return `${origin}/code?${q}`;
}

/** Where the code sits, in words: "payments · src/RefundService.java:12". */
export const codeWhere = (m: Pick<CodeMention, "repo" | "path" | "line">) => [m.repo, m.path ? `${m.path}${m.line ? `:${m.line}` : ""}` : ""].filter(Boolean).join(" · ");

/** The fully qualified name from a symbol key, with the member: "com.shop.RefundService.approve(Refund)". */
export function qualifiedName(symbolKey: string): string {
  const p = symbolKey.split("::");
  if (p.length < 3) return symbolKey;
  return p[3] ? `${p[2]}.${p[3]}` : p[2]!;
}

/**
 * Short names that tell apart code with the same name: "OrderService" stays as it is unless another
 * entry is also "OrderService", in which case each takes its package ("orders.OrderService").
 */
export function distinctNames<T extends Pick<CodeMention, "symbolKey" | "name">>(list: T[]): T[] {
  const count = new Map<string, number>();
  for (const m of list) count.set(m.name, (count.get(m.name) ?? 0) + 1);
  return list.map((m) => {
    if ((count.get(m.name) ?? 0) < 2) return m;
    const fqn = m.symbolKey.split("::")[2] ?? "";
    const parts = fqn.split(".");
    const pkg = parts.length > 1 ? parts[parts.length - 2] : undefined;
    return pkg ? { ...m, name: `${pkg}.${m.name}` } : m;
  });
}
