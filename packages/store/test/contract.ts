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

    it("finds ids by their first characters within one project and kind", async () => {
      const hex = artifactId.slice(4, 12);
      expect(await store.findIdsByPrefix(projectId, "Artifact", `art_${hex}`)).toEqual([artifactId]);
      expect(await store.findIdsByPrefix(projectId, "Segment", `art_${hex}`)).toEqual([]);
      expect(await store.findIdsByPrefix("prj_other", "Artifact", `art_${hex}`)).toEqual([]);
      expect(await store.findIdsByPrefix(projectId, "Source", "src")).toEqual(["src1"]);
      // A second project with two items, so one project's lookup never sees the other's and the limit holds.
      const other = newId("prj");
      await store.upsertProject({ id: other, organizationId: "org1", name: "Other", createdAt: T0 });
      const two = [newId("art"), newId("art")];
      for (const [i, id] of two.entries())
        await store.upsertArtifact({ id, projectId: other, sourceId: "src1", kind: "page", externalId: `x${i}`, title: "Other", authors: [], version: 1, contentHash: "x", status: "live", authority: 0.5, recordedAt: T0 });
      try {
        expect(await store.findIdsByPrefix(other, "Artifact", "art_", 10)).toEqual([...two].sort());
        expect(await store.findIdsByPrefix(other, "Artifact", "art_")).toHaveLength(2);
        expect(await store.findIdsByPrefix(other, "Artifact", "art_", 1)).toHaveLength(1);
        expect(await store.findIdsByPrefix(projectId, "Artifact", "art_", 10)).toEqual([artifactId]);
      } finally {
        await store.deleteProject(other);
      }
    });

    it("fences competing source checkpoints and never recreates a deleted source", async () => {
      const initial = { ...(await store.getSource("src1"))!, id: newId("src") };
      await store.upsertSource(initial);
      const results = await Promise.all(["one", "two"].map(encryptedBackfill =>
        store.replaceSourceIfCurrent(initial, { ...initial, encryptedBackfill })));
      expect(results.filter(Boolean)).toHaveLength(1);
      const saved = (await store.getSource(initial.id))!;
      await store.purgeSource(initial.id);
      expect(await store.replaceSourceIfCurrent(saved, initial)).toBe(false);
      expect(await store.getSource(initial.id)).toBeUndefined();
    });

    it("publishes only one competing artifact revision", async () => {
      const source = { ...(await store.getSource("src1"))!, id: newId("src") };
      await store.upsertSource(source);
      const previous = { ...(await store.getArtifact(artifactId))!, sourceId: source.id, id: newId("art"), externalId: "revision" };
      await store.upsertArtifact(previous);
      const kept = seg(projectId, previous.id, 0, "Keep this assessment", { sourceId: source.id });
      await store.upsertSegments([kept]);
      await store.patchSegments([kept.id], { verification: "verified", verifiedAt: T0 });
      const replacement = seg(projectId, previous.id, 1, "Unpublished replacement", { sourceId: source.id });
      await expect(store.publishRevision({ source, previous, artifact: { ...previous, version: previous.version + 1 },
        segments: [replacement], retired: [{ ...kept, status: "removed" }], links: [],
        embeddings: { model: "revision-test", dimensions: 3, records: [{ segmentId: replacement.id, vector: [1, 2] }] },
      })).rejects.toThrow("Invalid revision vector");
      expect(await store.getArtifact(previous.id)).toEqual(previous);
      expect(await store.getSegments([replacement.id])).toEqual([]);
      expect((await store.getSegments([kept.id]))[0]?.status).toBe("live");
      const results = await Promise.all(["one", "two"].map(title => store.publishRevision({ source, previous,
        artifact: { ...previous, title, version: previous.version + 1, visibility: "restricted", acl: ["ops"] }, segments: [kept], retired: [], links: [] })));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await store.publishRevision({ source, previous, artifact: { ...previous, status: "deleted" },
        segments: [], retired: [{ ...kept, status: "removed" }], links: [] })).toBe(false);
      expect(await store.getArtifact(previous.id)).toMatchObject({ version: previous.version + 1, status: "live", acl: ["ops"] });
      expect((await store.getSegments([kept.id]))[0]).toMatchObject({ verification: "verified", verifiedAt: T0, status: "live" });
      await store.purgeSource(source.id);
    });

    it("counts what each source holds", async () => {
      const counts = await store.countBySource(projectId);
      expect(counts["src1"]?.artifacts).toBeGreaterThanOrEqual(1);
      expect(Object.keys(await store.countBySource(newId("prj")))).toEqual([]);
    });

    it("breaks one source down by artifact kind and segment modality", async () => {
      const p = newId("prj");
      const a = { id: newId("art"), projectId: p, sourceId: "srcB", kind: "image" as const, externalId: "x.png", title: "x", authors: [], version: 1, contentHash: "h", status: "live" as const, authority: 0.5, recordedAt: T0 };
      await store.upsertArtifact(a);
      await store.upsertArtifact({ ...a, id: newId("art"), kind: "page", externalId: "p1" });
      await store.upsertSegments([
        seg(p, a.id, 0, "a whiteboard", { sourceId: "srcB", modality: "image" }),
        seg(p, a.id, 1, "its caption", { sourceId: "srcB" }),
        seg(p, a.id, 2, "more caption", { sourceId: "srcB" }),
      ]);
      const b = await store.sourceBreakdown(p, "srcB");
      expect(b.kinds).toEqual({ image: 1, page: 1 });
      expect(b.modalities).toEqual({ image: 1, text: 2 });
      expect(await store.sourceBreakdown(p, "nothing")).toEqual({ kinds: {}, modalities: {} });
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
      expect((await store.listSegments(projectId, { verification: ["verified"] })).map((s) => s.id)).toEqual([a.id]);
      expect((await store.listSegments(projectId, { verification: ["drifted"] }))).toEqual([]);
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

    it("defers a throttled job only for its current claim, and keeps the longest site cooldown", async () => {
      await store.enqueueJob({ id: "j-sync", projectId, kind: "sync-source", priority: 0, heavy: false, state: "queued", payload: {}, createdAt: T0, attempts: 0 });
      const claimed = (await store.claimJob({ heavyAllowed: true, kinds: ["sync-source"] }))!;
      expect(await store.deferJob(claimed.id, "someone-else", "2030-01-01T00:00:00.000Z")).toBe(false);
      expect(await store.deferJob(claimed.id, claimed.claimId!, "2030-01-01T00:00:00.000Z")).toBe(true);
      const deferred = (await store.listJobs(projectId, ["queued"])).find((j) => j.id === "j-sync")!;
      expect(deferred.notBefore).toBe("2030-01-01T00:00:00.000Z");
      expect(await store.claimJob({ heavyAllowed: true, kinds: ["sync-source"] })).toBeUndefined();
      const site = `site-${newId("x")}`;
      expect(await store.siteCooldown(site)).toBeUndefined();
      expect(await store.siteCooldown(site, "2030-01-01T00:01:00.000Z")).toBe("2030-01-01T00:01:00.000Z");
      expect(await store.siteCooldown(site, "2030-01-01T00:00:30.000Z")).toBe("2030-01-01T00:01:00.000Z");
      expect(await store.siteCooldown(site)).toBe("2030-01-01T00:01:00.000Z");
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

    it("takes back running jobs a dead process left behind, and only those (D-086)", async () => {
      // Claims and leases run on fixed early dates so jobs other tests leave running are never stale here.
      const at = (m: number) => new Date(Date.parse("2025-02-01T00:00:00.000Z") + m * 60_000).toISOString();
      const policy = { maxAttempts: 2, backoffMs: 60_000 };
      const job = (id: string): Job => ({ id, projectId, kind: "relink", priority: 5, heavy: false, state: "queued", payload: { n: 1 }, createdAt: T0, attempts: 0 });
      const dead = job(newId("job"));
      const alive = job(newId("job"));
      await store.enqueueJob(dead);
      await store.enqueueJob(alive);
      const c1 = (await store.claimJob({ heavyAllowed: true, kinds: ["relink"], at: at(0) }))!;
      const c2 = (await store.claimJob({ heavyAllowed: true, kinds: ["relink"], at: at(0) }))!;
      expect([c1.id, c2.id].sort()).toEqual([dead.id, alive.id].sort());
      expect(c1.claimId).toBeTruthy();
      expect(c1.claimId).not.toBe(c2.claimId);
      expect(c1.heartbeatAt).toBe(at(0));
      const claimOf = (id: string) => (id === c1.id ? c1 : c2).claimId!;

      // The live process renews its lease; the dead one does not.
      expect(await store.heartbeatJobs([{ id: alive.id, claimId: claimOf(alive.id) }, { id: dead.id, claimId: "claim_other" }], at(9))).toEqual([alive.id]);
      const reclaimed = await store.reclaimStaleJobs({ staleBefore: at(5), policy, at: at(10) });
      expect(reclaimed.map((j) => j.id)).toEqual([dead.id]);
      const back = (await store.listJobs(projectId)).find((j) => j.id === dead.id)!;
      expect(back).toMatchObject({ state: "queued", attempts: 1, notBefore: at(11), payload: { n: 1 } });
      expect(back.payload["lastError"]).toMatch(/interrupted/);
      expect(back.claimId).toBeUndefined();
      expect((await store.listJobs(projectId, ["running"])).some((j) => j.id === alive.id)).toBe(true);

      // The old claim can no longer renew or finish the job.
      expect(await store.heartbeatJobs([{ id: dead.id, claimId: claimOf(dead.id) }], at(10))).toEqual([]);
      expect(await store.finishJob(dead.id, "done", undefined, claimOf(dead.id))).toBe(false);
      expect((await store.listJobs(projectId)).find((j) => j.id === dead.id)?.state).toBe("queued");

      // Backoff: not claimable before notBefore.
      expect(await store.claimJob({ heavyAllowed: true, kinds: ["relink"], at: at(10) })).toBeUndefined();
      const again = (await store.claimJob({ heavyAllowed: true, kinds: ["relink"], at: at(12) }))!;
      expect(again).toMatchObject({ id: dead.id, state: "running", attempts: 2 });
      expect(again.notBefore).toBeUndefined();

      // Past the attempt limit the job is failed, not queued again.
      expect(await store.heartbeatJobs([{ id: alive.id, claimId: claimOf(alive.id) }], at(19))).toEqual([alive.id]);
      const gone = await store.reclaimStaleJobs({ staleBefore: at(15), policy, at: at(21) });
      expect(gone.map((j) => j.id)).toEqual([dead.id]);
      const [gaveUp] = gone;
      expect(gaveUp).toMatchObject({ id: dead.id, state: "failed", attempts: 2 });
      expect(gaveUp?.error).toMatch(/gave up after 2 attempts/);
      // The live job's own claim still finishes it.
      expect(await store.finishJob(alive.id, "done", undefined, claimOf(alive.id))).toBe(true);
      expect((await store.listJobs(projectId, ["done"])).some((j) => j.id === alive.id)).toBe(true);
    });

    it("hands one queued job to exactly one of several claimers racing for it", async () => {
      const id = newId("job");
      await store.enqueueJob({ id, projectId, kind: "relink", priority: 5, heavy: false, state: "queued", payload: {}, createdAt: T0, attempts: 0 });
      const at = "2025-04-01T00:00:00.000Z";
      const got = (await Promise.all(Array.from({ length: 6 }, () => store.claimJob({ heavyAllowed: true, kinds: ["relink"], at })))).filter(Boolean);
      expect(got.map((j) => j!.id)).toEqual([id]);
      expect((await store.listJobs(projectId)).find((j) => j.id === id)).toMatchObject({ state: "running", attempts: 1 });
      await store.finishJob(id, "done", undefined, got[0]!.claimId);
    });

    it("reclaims a running job written before heartbeats existed by its start time", async () => {
      const id = newId("job");
      await store.enqueueJob({ id, projectId, kind: "relink", priority: 5, heavy: false, state: "running", payload: {}, createdAt: T0, startedAt: "2025-03-01T00:00:00.000Z", attempts: 1 });
      const out = await store.reclaimStaleJobs({ staleBefore: "2025-03-01T00:05:00.000Z", policy: { maxAttempts: 3, backoffMs: 0 }, at: "2025-03-01T00:06:00.000Z" });
      expect(out.map((j) => j.id)).toContain(id);
      expect((await store.listJobs(projectId)).find((j) => j.id === id)).toMatchObject({ state: "queued", attempts: 1 });
      const claimed = await store.claimJob({ heavyAllowed: true, kinds: ["relink"], at: "2025-03-01T00:06:00.000Z" });
      expect(claimed?.id).toBe(id);
      await store.finishJob(id, "done", undefined, claimed!.claimId);
    });

    it("cancels only queued jobs and runs failed or cancelled ones again as new", async () => {
      const job = (id: string, state: Job["state"], extra: Partial<Job> = {}): Job => ({ id, projectId, kind: "verify", priority: 5, heavy: false, state, payload: { segmentIds: [] }, createdAt: T0, attempts: 0, ...extra });
      const [q, r, f] = [newId("job"), newId("job"), newId("job")];
      await store.enqueueJob(job(q, "queued", { notBefore: "2099-01-01T00:00:00.000Z" }));
      await store.enqueueJob(job(r, "running", { attempts: 1, claimId: "c1", heartbeatAt: "2099-01-01T00:00:00.000Z" }));
      await store.enqueueJob(job(f, "failed", { attempts: 3, error: "worker down", finishedAt: T0, startedAt: T0 }));
      expect(await store.cancelQueuedJob(q, "2025-05-01T00:00:00.000Z")).toBe(true);
      expect(await store.cancelQueuedJob(q)).toBe(false);
      expect(await store.cancelQueuedJob(r)).toBe(false);
      expect(await store.cancelQueuedJob("job_missing")).toBe(false);
      expect(await store.getJob(q)).toMatchObject({ state: "cancelled", finishedAt: "2025-05-01T00:00:00.000Z" });
      expect((await store.getJob(q))?.notBefore).toBeUndefined();
      expect(await store.retryJob(r)).toBeUndefined();
      const again = await store.retryJob(f);
      expect(again).toMatchObject({ id: f, state: "queued", attempts: 0, payload: { segmentIds: [], lastError: "worker down" } });
      expect(again?.error).toBeUndefined();
      expect(await store.getJob(f)).toEqual(again);
      expect((await store.listJobs(projectId, ["queued"])).some((j) => j.id === f)).toBe(true);
      expect((await store.retryJob(q))?.state).toBe("queued");
      for (const id of [q, f]) await store.cancelQueuedJob(id);
      await store.finishJob(r, "done", undefined, "c1");
      expect(await store.getJob("job_missing")).toBeUndefined();
    });

    it("lists a project's credentials and deletes an empty organization", async () => {
      await store.putCredential({ id: "cred-list-1", projectId, kind: "github-pat", label: "git: shop", ciphertext: "x", createdAt: T0 });
      await store.putCredential({ id: "cred-list-2", projectId: "prj_elsewhere", kind: "other", label: "other", ciphertext: "y", createdAt: T0 });
      expect((await store.listCredentials(projectId)).map((c) => c.id)).toContain("cred-list-1");
      expect((await store.listCredentials(projectId)).map((c) => c.id)).not.toContain("cred-list-2");
      await store.deleteCredential("cred-list-2");
      await store.upsertOrganization({ id: "org-empty", name: "Empty", createdAt: T0 });
      await store.deleteOrganization("org-empty");
      expect((await store.listOrganizations()).map((o) => o.id)).not.toContain("org-empty");
      expect((await store.listOrganizations()).map((o) => o.id)).toContain("org1");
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
