import { describe, expect, it } from "vitest";
import type { Artifact, ArtifactKind, Link } from "@kg/core";
import { MemoryStore } from "@kg/store";
import { entityIdFor } from "@kg/pipeline";
import { bucketStart, changeTimeline, formatChangeTimeline, NO_TICKET } from "../src/index.js";

const P = "prj_changes";
let n = 0;
const art = (kind: ArtifactKind, title: string, createdAt: string, extra: Partial<Artifact> = {}): Artifact => ({
  id: `art_${++n}`, projectId: P, sourceId: "src_1", kind, externalId: `${kind}:${n}`, title, authors: [], createdAt, version: 1,
  contentHash: String(n), status: "live", authority: 0.5, recordedAt: createdAt, ...extra,
});
const ref = (from: string, key: string): Link => ({ id: `lnk_${from}_${key}`, projectId: P, type: "REFERENCES_TICKET", from, to: entityIdFor(P, "ticket", key), method: "source-link", confidence: 0.99, createdAt: "2026-01-01T00:00:00.000Z" });

async function seed(): Promise<MemoryStore> {
  const store = new MemoryStore();
  await store.init();
  await store.upsertEntities(["PAY-1", "PAY-2", "ORD-7"].map((key) => ({ id: entityIdFor(P, "ticket", key), projectId: P, kind: "ticket" as const, key, name: key })));
  const epic = art("issue", "PAY-1: Card refunds", "2026-09-01T10:00:00.000Z", { metadata: { key: "PAY-1", type: "Epic", components: ["payments"] } });
  const story = art("issue", "PAY-2: Refund over 500 needs approval", "2026-09-03T10:00:00.000Z", { metadata: { key: "PAY-2", type: "Story", epic: "PAY-1", components: ["payments", "console"], resolvedAt: "2026-09-20T10:00:00.000Z" } });
  const order = art("issue", "ORD-7: Reserve stock", "2026-10-02T10:00:00.000Z", { metadata: { key: "ORD-7", type: "Story", components: ["orders"] } });
  const c1 = art("commit", "PAY-2 add approval check", "2026-09-10T10:00:00.000Z", { repo: "payments", metadata: { parents: ["a"] } });
  const c2 = art("commit", "PAY-2 tests", "2026-09-11T10:00:00.000Z", { repo: "payments", metadata: { parents: ["b"] } });
  const merge = art("commit", "Merge branch", "2026-09-12T10:00:00.000Z", { repo: "payments", metadata: { parents: ["c", "d"] } });
  const c3 = art("commit", "tidy logging", "2026-10-05T10:00:00.000Z", { repo: "orders", metadata: { parents: ["e"] } });
  const old = art("commit", "ancient", "2024-01-05T10:00:00.000Z", { repo: "orders" });
  const pr = art("pull-request", "PAY-2: approval for large refunds", "2026-09-09T10:00:00.000Z", { repo: "payments", url: "https://github.example/acme/payments/pull/4", metadata: { mergedAt: "2026-09-13T10:00:00.000Z" } });
  for (const a of [epic, story, order, c1, c2, merge, c3, old, pr]) await store.upsertArtifact(a);
  await store.upsertLinks([ref(c1.id, "PAY-2"), ref(c2.id, "PAY-2"), ref(pr.id, "PAY-2")]);
  return store;
}

describe("change timeline", () => {
  it("starts weeks on Monday and months on the first", () => {
    expect(bucketStart("2026-09-13T23:00:00.000Z", "week")).toBe("2026-09-07");
    expect(bucketStart("2026-09-14T00:00:00.000Z", "week")).toBe("2026-09-14");
    expect(bucketStart("2026-09-13T23:00:00.000Z", "month")).toBe("2026-09-01");
  });

  it("counts work per repository, leaving out merges and work outside the window", async () => {
    const store = await seed();
    const t = await changeTimeline(store, P, { by: "repo", bucket: "month", from: "2026-08-01", to: "2026-11-01" });
    expect(t.groups.map((g) => g.key)).toEqual(["payments", "orders"]);
    const pay = t.groups[0]!;
    expect(pay.total).toEqual({ commits: 2, prsOpened: 1, prsMerged: 1, ticketsCreated: 0, ticketsResolved: 0 });
    expect(pay.buckets.map((b) => b.start)).toEqual(["2026-08-01", "2026-09-01", "2026-10-01"]);
    expect(pay.buckets[1]!.commits).toBe(2);
    expect(pay.recent[0]).toMatchObject({ kind: "pr-merged", url: "https://github.example/acme/payments/pull/4" });
    expect(t.groups[1]!.total.commits).toBe(1);
  });

  it("reaches epics and components through referenced tickets", async () => {
    const store = await seed();
    const byEpic = await changeTimeline(store, P, { by: "epic", bucket: "month", from: "2026-08-01", to: "2026-11-01" });
    const epic = byEpic.groups.find((g) => g.key === "PAY-1")!;
    expect(epic.total).toEqual({ commits: 2, prsOpened: 1, prsMerged: 1, ticketsCreated: 2, ticketsResolved: 1 });
    expect(byEpic.groups.find((g) => g.key === NO_TICKET)!.total.commits).toBe(1);
    expect(byEpic.groups.find((g) => g.key === "(no epic)")!.total.ticketsCreated).toBe(1);
    const byComponent = await changeTimeline(store, P, { by: "component", bucket: "week", from: "2026-09-01", to: "2026-10-01", only: ["console", "payments"] });
    expect(byComponent.groups.map((g) => g.key).sort()).toEqual(["console", "payments"]);
    expect(byComponent.groups.find((g) => g.key === "console")!.total.commits).toBe(2);
    expect(formatChangeTimeline(byComponent)).toContain("payments: 2 commits, 1/1 PRs merged/opened, 1/2 tickets resolved/created");
  });

  it("folds groups past the limit together", async () => {
    const store = await seed();
    const t = await changeTimeline(store, P, { by: "repo", from: "2026-08-01", to: "2026-11-01", limit: 1 });
    expect(t.groups).toHaveLength(1);
    expect(t.others).toMatchObject({ groups: 1, commits: 1 });
  });
});
