import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { claudeCommands, genericSetup, listMcpTools, mcpJson, mcpUrlFor, shellQuote } from "../src/lib/agent.js";
import { codeGraphUiUrl, timeAgo } from "../src/lib/format.js";
import { errorText } from "../src/lib/http.js";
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

  it("links the code graph by its origin only, and never to anything but http or https", () => {
    expect(codeGraphUiUrl("http://localhost:9090/mcp")).toBe("http://localhost:9090/");
    expect(codeGraphUiUrl("https://graph.internal:8443/mcp?x=1")).toBe("https://graph.internal:8443/");
    expect(codeGraphUiUrl("javascript:alert(1)")).toBeUndefined();
    expect(codeGraphUiUrl("not a url")).toBeUndefined();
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
