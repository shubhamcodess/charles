import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { FOREVER, newId, type Artifact, type Convention, type Decision, type Job, type Link, type Segment } from "@kg/core";
import type { KnowledgeStore, SnapshotRecord } from "../src/index.js";

const T0 = "2025-01-01T00:00:00.000Z";

export function seg(projectId: string, artifactId: string, ordinal: number, text: string, extra: Partial<Segment> = {}): Segment {
  return {
    id: newId("seg"),
    projectId,
    sourceId: "src1",
    artifactId,
    kind: "page",
    ordinal,
    modality: "text",
    text,
    embedText: text,
    locator: {},
    contentHash: String(ordinal),
    tokenCount: 10,
    authority: 0.7,
    status: "live",
    verification: "unverified",
    validFrom: T0,
    validTo: FOREVER,
    recordedAt: T0,
    recordEnd: FOREVER,
    ...extra,
  };
}

/** Behaviour every KnowledgeStore adapter must share. */
export function storeContract(name: string, make: () => Promise<KnowledgeStore>, enabled = true) {
  describe.skipIf(!enabled)(`KnowledgeStore contract: ${name}`, () => {
    let store: KnowledgeStore;
    const projectId = newId("prj");
    const artifactId = newId("art");

    beforeAll(async () => {
      store = await make();
      await store.init();
      await store.upsertOrganization({ id: "org1", name: "Acme", createdAt: T0 });
      await store.upsertProject({ id: projectId, organizationId: "org1", name: "Payments", createdAt: T0 });
      await store.upsertSource({ id: "src1", projectId, kind: "confluence", name: "Space", route: "rest-token", root: { space: "PAY" }, schedule: "manual", createdAt: T0, credentialId: "cred1" });
      const art: Artifact = {
        id: artifactId, projectId, sourceId: "src1", kind: "page", externalId: "123", title: "Refund design", authors: [], version: 1,
        contentHash: "h", status: "live", authority: 0.75, recordedAt: T0,
      };
      await store.upsertArtifact(art);
    });
    afterAll(async () => {
      await store.deleteProject(projectId);
      await store.close();
    });

    it("stores and finds artifacts", async () => {
      expect((await store.findArtifact(projectId, "src1", "123"))?.title).toBe("Refund design");
      expect(await store.listArtifacts(projectId, { kinds: ["issue"] })).toHaveLength(0);
    });

    it("searches text and vectors with current-time filtering", async () => {
      const a = seg(projectId, artifactId, 0, "The refund flow posts to the ledger service", { repo: "payments" });
      const b = seg(projectId, artifactId, 1, "Deploy with helm charts", { repo: "infra" });
      const old = seg(projectId, artifactId, 2, "Refunds were handled by the legacy refund batch", { recordEnd: "2025-06-01T00:00:00.000Z" });
      await store.upsertSegments([a, b, old]);
      await store.setEmbeddings("test/model", 3, [
        { segmentId: a.id, vector: [1, 0, 0] },
        { segmentId: b.id, vector: [0, 1, 0] },
        { segmentId: old.id, vector: [0.9, 0.1, 0] },
      ]);
      const txt = await store.textSearch(projectId, "refund ledger", 10);
      expect(txt[0]?.id).toBe(a.id);
      expect(txt.map((x) => x.id)).not.toContain(old.id);
      const hist = await store.textSearch(projectId, "refund", 10, { includeHistory: true });
      expect(hist.map((x) => x.id)).toContain(old.id);
      const asOf = await store.textSearch(projectId, "refund", 10, { asOf: "2025-03-01T00:00:00.000Z" });
      expect(asOf.map((x) => x.id)).toContain(old.id);
      const vec = await store.vectorSearch(projectId, "test/model", 3, [1, 0, 0], 2);
      expect(vec[0]?.id).toBe(a.id);
      expect(vec.map((x) => x.id)).not.toContain(old.id);
      const infra = await store.vectorSearch(projectId, "test/model", 3, [1, 0, 0], 5, { repos: ["infra"] });
      expect(infra.map((x) => x.id)).toEqual([b.id]);
      expect(await store.segmentsMissingEmbedding(projectId, "test/model", 3, 10)).toEqual([]);
      expect(await store.vectorSearch(projectId, "other/model", 3, [1, 0, 0], 2)).toEqual([]);
      await store.patchSegments([a.id], { verification: "verified", verifiedAt: "abc" });
      expect((await store.getSegments([a.id]))[0]?.verification).toBe("verified");
      expect((await store.listSegmentsByArtifact(artifactId)).map((s) => s.ordinal)).toEqual([0, 1]);
    });

    it("keeps links, rejects survive re-linking", async () => {
      const [s] = await store.listSegmentsByArtifact(artifactId);
      await store.upsertCodeRefs([{ id: "cr1", projectId, symbolKey: "payments::class::a.Refund", repo: "payments", kind: "class", fqn: "a.Refund", exists: true }]);
      const l: Link = { id: "l1", projectId, type: "MENTIONS", from: s!.id, to: "cr1", method: "lexicon", confidence: 0.9, evidence: "Refund", createdAt: T0 };
      await store.upsertLinks([l]);
      expect((await store.linksFrom([s!.id], ["MENTIONS"]))[0]?.to).toBe("cr1");
      expect((await store.linksTo(["cr1"]))[0]?.from).toBe(s!.id);
      await store.setLinkRejected("l1", true);
      await store.deleteLinksFrom([s!.id], ["MENTIONS"], ["lexicon"]);
      await store.upsertLinks([l]);
      expect((await store.linksTo(["cr1"]))[0]?.rejected).toBe(true);
      expect((await store.getCodeRef(projectId, "payments::class::a.Refund"))?.fqn).toBe("a.Refund");
    });

    it("filters decisions", async () => {
      const d: Decision = {
        id: "d1", projectId, statement: "Use outbox", scope: ["payments"], status: "accepted", decidedAt: T0, deciders: [], authority: 1,
        confidence: 0.9, origin: "human", evidence: [], validFrom: T0, validTo: FOREVER, recordedAt: T0, recordEnd: FOREVER,
      };
      await store.upsertDecision(d);
      expect(await store.listDecisions(projectId, { scope: ["PAYMENTS"] })).toHaveLength(1);
      expect(await store.listDecisions(projectId, { status: ["superseded"] })).toHaveLength(0);
    });

    it("claims jobs by priority and weight", async () => {
      const job = (id: string, priority: number, heavy: boolean): Job => ({ id, projectId, kind: "embed", priority, heavy, state: "queued", payload: {}, createdAt: T0, attempts: 0 });
      await store.enqueueJob(job("j-heavy", 0, true));
      await store.enqueueJob(job("j-light", 10, false));
      expect((await store.claimJob({ heavyAllowed: false }))?.id).toBe("j-light");
      expect((await store.claimJob({ heavyAllowed: true }))?.id).toBe("j-heavy");
      expect(await store.claimJob({ heavyAllowed: true })).toBeUndefined();
      await store.finishJob("j-heavy", "failed", "boom");
      expect((await store.listJobs(projectId, ["failed"]))[0]?.error).toBe("boom");
    });

    it("queues a finished job again when it is enqueued under the same id", async () => {
      await store.enqueueJob({ id: "j-media", projectId, kind: "media", priority: 100, heavy: true, state: "queued", payload: { n: 1 }, createdAt: T0, attempts: 0 });
      const claimed = (await store.claimJob({ heavyAllowed: true, kinds: ["media"] }))!;
      await store.finishJob(claimed.id, "failed", "worker down");
      const failed = (await store.listJobs(projectId, ["failed"])).find((j) => j.id === "j-media")!;
      const { error: _e, finishedAt: _f, startedAt: _s, ...rest } = failed;
      await store.enqueueJob({ ...rest, state: "queued", payload: { n: 1, lastError: "worker down" } });
      expect((await store.listJobs(projectId, ["failed"])).some((j) => j.id === "j-media")).toBe(false);
      const again = (await store.claimJob({ heavyAllowed: true, kinds: ["media"] }))!;
      expect(again).toMatchObject({ id: "j-media", attempts: 2, payload: { n: 1, lastError: "worker down" } });
      expect(again.error).toBeUndefined();
    });

    it("keeps reviewed conventions when mining replaces candidates", async () => {
      const c = (id: string, rule: string): Convention => ({ id, projectId, repo: "shop", rule, kind: "review", support: 3, total: 3, examples: [], confirmed: false });
      await store.replaceConventions(projectId, "shop", "review", [c("cv1", "Log with the order id"), c("cv2", "Avoid field injection"), c("cv3", "Name tests after behaviour")]);
      expect((await store.reviewConvention("cv1", { confirmed: true, reviewedBy: "ana", reviewedAt: T0 }))?.confirmed).toBe(true);
      await store.reviewConvention("cv2", { confirmed: false, rejected: true, reviewedBy: "ana", reviewedAt: T0 });
      expect(await store.reviewConvention("missing", { confirmed: true })).toBeUndefined();
      await store.replaceConventions(projectId, "shop", "review", [c("cv1", "changed"), c("cv2", "again"), c("cv4", "Use constructor injection")]);
      const all = Object.fromEntries((await store.listConventions(projectId, "shop")).map((x) => [x.id, x]));
      expect(Object.keys(all).sort()).toEqual(["cv1", "cv2", "cv4"]);
      expect(all["cv1"]).toMatchObject({ rule: "Log with the order id", confirmed: true, reviewedBy: "ana" });
      expect(all["cv2"]).toMatchObject({ rule: "Avoid field injection", rejected: true });
    });

    it("exports a snapshot without credentials", async () => {
      const recs: SnapshotRecord[] = [];
      for await (const r of store.exportProject(projectId)) recs.push(r);
      const src = recs.find((r) => r.type === "source");
      expect(src && src.type === "source" && src.data.credentialId).toBeFalsy();
      expect(recs.filter((r) => r.type === "embedding").length).toBe(3);
      expect(recs.some((r) => r.type === "link")).toBe(true);
    });
  });
}
