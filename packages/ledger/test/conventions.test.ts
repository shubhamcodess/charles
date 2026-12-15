import { describe, expect, it } from "vitest";
import { now, type Source } from "@kg/core";
import { HashingEmbedder } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { Ingestor, IngestRun } from "@kg/pipeline";
import { commitInfo, mineCommitConventions, mineConventions, reviewConvention, type CommitInfo } from "../src/index.js";

const c = (title: string, files: string[] = [], body = "", at = "2026-11-01T00:00:00.000Z"): CommitInfo => ({ title, body, files, at });

describe("commit conventions", () => {
  it("reads the git connector's commit text", () => {
    expect(commitInfo("feat(orders): add retry\n\nWhy we retry.\n\nFiles changed:\n- src/A.java\n- src/ATest.java")).toEqual({
      title: "feat(orders): add retry", body: "Why we retry.", files: ["src/A.java", "src/ATest.java"],
    });
  });

  it("reports only rules most commits follow, with counts and examples", () => {
    const commits = [
      ...Array.from({ length: 9 }, (_, i) => c(`feat(orders): ORD-${i} add step ${i}`, [`src/main/Order${i}.java`, `src/test/Order${i}Test.java`], "Signed-off-by: Ana <a@x>", `2026-11-${String(i + 10)}T00:00:00.000Z`)),
      c("fix: ORD-99 handle empty cart", ["src/main/Cart.java"]),
      c("Merge pull request #12 from x/y"),
      c("Updated README.", ["README.md"]),
    ];
    const all = mineCommitConventions("p", "shop", commits);
    const by = (start: string) => all.find((r) => r.rule.startsWith(start));
    expect(by("Commit titles follow Conventional Commits")).toMatchObject({ support: 10, total: 11 });
    expect(by("Commit titles follow Conventional Commits")!.rule).toContain("types used: feat, fix");
    expect(by("Conventional commit titles name a scope")).toMatchObject({ support: 9, total: 10 });
    expect(by("Commit titles put the ticket key first")).toMatchObject({ support: 10, total: 11 });
    expect(by("Commits that change code also change tests")).toMatchObject({ support: 9, total: 10 });
    expect(by("Commits carry a Signed-off-by trailer")).toMatchObject({ support: 9, total: 11 });
    // Imperative fails on "Updated", but 10/11 still clears the 0.8 bar; full stops are 1/11.
    expect(by("Commit titles use the imperative")).toMatchObject({ support: 10, total: 11 });
    expect(by("Commit titles follow Conventional Commits")!.examples[0]).toBe("feat(orders): ORD-8 add step 8");
    expect(by("Commit titles follow Conventional Commits")!.lastSeen).toBe("2026-11-18T00:00:00.000Z");
    // The merge commit is left out; too few commits means no rules at all.
    expect(mineCommitConventions("p", "shop", commits.slice(0, 5))).toEqual([]);
  });
});

describe("review conventions", () => {
  it("clusters repeated review asks across pull requests and keeps people's verdicts", async () => {
    const store = new MemoryStore();
    await store.init();
    await store.upsertOrganization({ id: "o", name: "o", createdAt: now() });
    await store.upsertProject({ id: "p1", organizationId: "o", name: "Shop", createdAt: now() });
    const gh: Source = { id: "gh", projectId: "p1", kind: "github", name: "shop", route: "rest-token", root: {}, schedule: "manual", createdAt: now() };
    await store.upsertSource(gh);
    const ingestor = new Ingestor(store);
    const run = await IngestRun.open(store, "p1");
    const thread = async (pr: number, id: number, reviewer: string, body: string) =>
      ingestor.ingest(run, gh, {
        externalId: `pr:${pr}/thread:${id}`, kind: "review-thread", title: `Review: src/A.java (#${pr})`, authors: [reviewer], repo: "shop", updatedAt: `2026-10-${String(10 + id).padStart(2, "0")}T00:00:00.000Z`,
        blocks: [{ headingPath: [], kind: "comment", standalone: true, text: `Review thread on src/A.java line 3 in PR #${pr}.\n\n${reviewer}: ${body}\n\nraj: done` }],
        metadata: { pr },
      });
    await thread(1, 1, "ana", "Please use constructor injection instead of field injection for this service.");
    await thread(2, 2, "ben", "Please use constructor injection instead of field injection here.");
    await thread(3, 3, "ana", "Use constructor injection instead of field injection for this class please.");
    await thread(3, 4, "ana", "Please use constructor injection instead of field injection, same as above.");
    await thread(4, 5, "ben", "Rename this variable to something that says what it holds.");
    await thread(5, 6, "ana", "LGTM");
    const embedder = new HashingEmbedder(256);
    const report = await mineConventions(store, "p1", embedder, { similarity: 0.6 });
    expect(report.repos).toEqual([{ repo: "shop", commits: 0, commitRules: 0, reviewComments: 5, reviewCandidates: 1 }]);
    const [cand] = await store.listConventions("p1", "shop");
    expect(cand).toMatchObject({ kind: "review", support: 3, total: 3, confirmed: false });
    expect(cand!.rule).toMatch(/^Reviewers ask: "(Please )?[Uu]se constructor injection instead of field injection/);
    expect(cand!.examples).toHaveLength(3);

    // A rejected candidate is not offered again; a confirmed one survives re-mining.
    await reviewConvention(store, "p1", cand!.id, "reject", "ana");
    await mineConventions(store, "p1", embedder, { similarity: 0.6 });
    const after = await store.listConventions("p1", "shop");
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: cand!.id, rejected: true, reviewedBy: "ana" });
    const confirmed = await reviewConvention(store, "p1", cand!.id, "confirm", "ben", "Inject dependencies through the constructor, not fields.");
    expect(confirmed).toMatchObject({ confirmed: true, rejected: false, rule: "Inject dependencies through the constructor, not fields." });
    await expect(reviewConvention(store, "p1", "cnv_missing", "confirm", "ben")).rejects.toThrow(/not found/);

    // A verdict given by mistake can be reopened; it is then a candidate again and mining can replace it.
    await expect(reviewConvention(store, "p1", cand!.id, "reopen", "ben", "new words")).rejects.toThrow(/only a confirmed rule/);
    await expect(reviewConvention(store, "p1", cand!.id, "confirm", "ben", "x".repeat(301))).rejects.toThrow(/300 characters/);
    const reopened = await reviewConvention(store, "p1", cand!.id, "reopen", "ben");
    expect(reopened).toMatchObject({ confirmed: false, rejected: false });
    await mineConventions(store, "p1", embedder, { similarity: 0.6 });
    expect((await store.listConventions("p1", "shop"))[0]).toMatchObject({ id: cand!.id, confirmed: false });
  });

  it("lets a commit rule be rejected or reopened, never confirmed", async () => {
    const store = new MemoryStore();
    await store.init();
    await store.replaceConventions("p1", "shop", "commit", [{ id: "cnv_c1", projectId: "p1", repo: "shop", kind: "commit", rule: "Commit titles are 72 characters or fewer.", support: 9, total: 10, examples: [], confirmed: false }]);
    await expect(reviewConvention(store, "p1", "cnv_c1", "confirm", "ana")).rejects.toThrow(/counted from history/);
    expect(await reviewConvention(store, "p1", "cnv_c1", "reject", "ana")).toMatchObject({ rejected: true });
    expect(await reviewConvention(store, "p1", "cnv_c1", "reopen", "ana")).toMatchObject({ rejected: false, confirmed: false });
  });
});
