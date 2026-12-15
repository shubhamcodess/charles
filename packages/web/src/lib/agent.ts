/**
 * The agent setup snippets, as pure functions so they are tested. They mirror `kg mcp-config`: the
 * knowledge server, and the code graph beside it when the project is paired. A key is filled in only
 * when the operator has just made one on the page; otherwise the snippet names an environment variable.
 */
export const KEY_ENV = "KG_API_KEY";
export const CODE_GRAPH_KEY_ENV = "CODE_GRAPH_API_KEY";

export interface AgentSetup {
  mcpUrl: string;
  /** A key made on this page, shown once; omitted, the snippets use the environment variable. */
  key?: string;
  /** The paired code graph's MCP address, if any. */
  codeGraphUrl?: string;
}

/** The MCP address: the server's configured public address, or this page's own origin. */
export function mcpUrlFor(origin: string, publicUrl?: string): string {
  const base = (publicUrl ?? origin).replace(/\/+$/, "");
  return base.endsWith("/mcp") ? base : `${base}/mcp`;
}

const envRef = (name: string) => "${" + name + "}";
const keyText = (s: AgentSetup) => s.key ?? envRef(KEY_ENV);

/** `.mcp.json` for Claude Code, Cursor and others that read the same shape. */
export function mcpJson(s: AgentSetup): string {
  const servers: Record<string, unknown> = {
    knowledge: { type: "http", url: s.mcpUrl, headers: { Authorization: `Bearer ${keyText(s)}` } },
  };
  if (s.codeGraphUrl) servers["code-graph"] = { type: "http", url: s.codeGraphUrl, headers: { Authorization: `Bearer ${envRef(CODE_GRAPH_KEY_ENV)}` } };
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

/** Quotes a value for a POSIX shell when it needs it. */
export const shellQuote = (v: string) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);

/** The `claude mcp add` commands. With no key, the shell expands the environment variable. */
export function claudeCommands(s: AgentSetup): string {
  const header = s.key ? shellQuote(`Authorization: Bearer ${s.key}`) : `"Authorization: Bearer $${KEY_ENV}"`;
  const lines = [`claude mcp add --transport http knowledge ${shellQuote(s.mcpUrl)} --header ${header}`];
  if (s.codeGraphUrl) lines.push(`claude mcp add --transport http code-graph ${shellQuote(s.codeGraphUrl)} --header "Authorization: Bearer $${CODE_GRAPH_KEY_ENV}"`);
  return lines.join("\n");
}

/** For any other MCP client: the three facts it needs. */
export function genericSetup(s: AgentSetup): string {
  return [
    "Transport:  Streamable HTTP",
    `URL:        ${s.mcpUrl}`,
    `Header:     Authorization: Bearer ${s.key ?? `<${KEY_ENV}>`}`,
  ].join("\n");
}

/** Asks an MCP server for its tools, as an agent would on connecting: one stateless JSON-RPC call. */
export async function listMcpTools(mcpUrl: string, key: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const res = await fetchImpl(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (res.status === 401 || res.status === 403) throw new Error("The server did not accept this key.");
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  const text = await res.text();
  // Streamable HTTP may answer as an event stream: take the first data line.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5);
  const body = JSON.parse(json) as { result?: { tools?: Array<{ name: string }> }; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "The server returned an error.");
  return (body.result?.tools ?? []).map((t) => t.name);
}
