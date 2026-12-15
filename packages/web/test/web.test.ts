import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codeGraphUiUrl, timeAgo } from "../src/lib/format.js";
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

  it("has an up-to-date copy of the API description (run pnpm --filter @kg/web gen:api)", () => {
    const committed = JSON.parse(readFileSync(join(here, "..", "openapi.json"), "utf8"));
    expect(committed).toEqual(JSON.parse(JSON.stringify(currentOpenApi())));
  });
});
