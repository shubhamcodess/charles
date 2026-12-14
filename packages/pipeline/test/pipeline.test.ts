import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { now, type Job, type Source } from "@kg/core";
import { HashingEmbedder, NativeConverter } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { packsFrom } from "@kg/connectors";
import { StaticCodeGraph, codeSymbol } from "@kg/linking";
import { JobRunner, PRIORITY, SyncService, dueSources, redactSecrets, scheduleInterval, segmentDocument, type SyncDeps } from "../src/index.js";

const tmp = (p = "kg-pipe-") => mkdtemp(join(tmpdir(), p));

async function setup(source: Omit<Source, "projectId" | "createdAt" | "schedule"> & { schedule?: string }, extra: Partial<SyncDeps> = {}) {
  const store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o1", name: "Org", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o1", name: "Orders", createdAt: now() });
  await store.upsertSource({ schedule: "manual", ...source, projectId: "p1", createdAt: now() });
  const embedder = new HashingEmbedder(64);
  const svc = new SyncService({
    store, embedder, packs: packsFrom([]), converters: [new NativeConverter()], mirrorsDir: await tmp("kg-mirrors-"),
    secrets: { revealSecret: async () => "", updateSecret: async () => {} }, ...extra,
  });
  return { store, svc, embedder };
}

const para = (topic: string, n: number) => Array.from({ length: n }, (_, i) => `${topic} sentence ${i} explains how the order flow handles retries and idempotency keys in detail.`).join(" ");

describe("segmenter and redaction", () => {
  it("keeps heading paths, splits long sections and repeats table headers", () => {
    const rows = Array.from({ length: 120 }, (_, i) => `| r${i} | value ${i} with some words to make the row longer |`).join("\n");
    const segs = segmentDocument({
      title: "Runbook",
      blocks: [
        { headingPath: ["Runbook", "Retries"], text: para("Retry", 60) },
        { headingPath: ["Runbook", "Limits"], kind: "table", text: `| key | value |\n|---|---|\n${rows}` },
      ],
    }, { minTokens: 50, maxTokens: 300 });
    expect(segs.length).toBeGreaterThan(3);
    expect(segs.every((s) => s.tokenCount <= 600)).toBe(true);
    const tables = segs.filter((s) => s.headingPath.at(-1) === "Limits");
    expect(tables.length).toBeGreaterThan(1);
    expect(tables.every((s) => s.text.startsWith("| key | value |"))).toBe(true);
    expect(segs[0]!.embedText.startsWith("Runbook\nRunbook > Retries")).toBe(true);
  });

  it("redacts secrets but leaves placeholders and prose alone", () => {
    const r = redactSecrets("token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and password: hunter2secret\npassword: <your-password>\nAuthorization: Bearer abc.def.ghi.jkl.mno");
    expect(r.text).not.toContain("ghp_abc");
    expect(r.text).not.toContain("hunter2secret");
    expect(r.text).toContain("<your-password>");
    expect(r.text).not.toContain("abc.def.ghi.jkl");
    expect(Object.values(r.counts).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3);
  });
});

describe("incremental sync", () => {
  it("touches only changed segments, keeps history and tombstones deletions", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "retries.md"), `# Retries\n\n## Policy\n\n${para("Policy", 20)}\n\n## Backoff\n\n${para("Backoff", 20)}\n`);
    await writeFile(join(dir, "limits.md"), `# Limits\n\nThe order API allows 50 requests per second per tenant.\n`);
    const { store, svc } = await setup({ id: "s1", kind: "folder", name: "docs", route: "local", root: { path: dir } });

    const first = await svc.syncSource("s1");
    expect(first.documents).toBe(2);
    expect(first.segmentsAdded).toBeGreaterThan(2);
    expect(first.embedded).toBe(first.segmentsAdded);
    const before = await store.listSegments("p1");

    // Change one section of one file.
    await writeFile(join(dir, "retries.md"), `# Retries\n\n## Policy\n\n${para("Policy", 20)}\n\n## Backoff\n\nBackoff is now exponential with full jitter, capped at 30 seconds.\n`);
    const second = await svc.syncSource("s1");
    expect(second.documents).toBe(1);
    expect(second.segmentsKept).toBeGreaterThan(0);
    expect(second.segmentsAdded).toBeGreaterThan(0);
    expect(second.segmentsRetracted).toBeGreaterThan(0);
    expect(second.embedded).toBe(second.segmentsAdded);

    const after = await store.listSegments("p1");
    const keptIds = before.filter((s) => s.locator.headingPath?.includes("Policy")).map((s) => s.id);
    expect(keptIds.length).toBeGreaterThan(0);
    for (const id of keptIds) expect(after.some((s) => s.id === id)).toBe(true);
    expect(after.some((s) => s.text.includes("full jitter"))).toBe(true);
    expect(after.some((s) => s.text.includes("Backoff sentence 0"))).toBe(false);

    // The old Backoff text is still there as history, linked from its replacement.
    const retracted = (await store.listSegments("p1", { includeHistory: true })).filter((s) => s.text.includes("Backoff sentence 0"));
    expect(retracted.length).toBeGreaterThan(0);
    const newBackoff = after.find((s) => s.text.includes("full jitter"))!;
    const prev = await store.linksFrom([newBackoff.id], ["PREVIOUS_VERSION"]);
    expect(prev.map((l) => l.to)).toEqual(expect.arrayContaining([retracted[0]!.id]));

    // Nothing changed: nothing touched.
    const third = await svc.syncSource("s1");
    expect(third.documents + third.segmentsAdded + third.segmentsRetracted + third.embedded).toBe(0);

    // A deleted file is tombstoned and its segments stop being current.
    await rm(join(dir, "limits.md"));
    const fourth = await svc.syncSource("s1");
    expect(fourth.tombstoned).toBe(1);
    expect((await store.listSegments("p1")).some((s) => s.text.includes("50 requests"))).toBe(false);
    const art = (await store.findArtifact("p1", "s1", "limits.md"))!;
    expect(art.status).toBe("deleted");
    expect((await store.getSource("s1"))!.lastSyncAt).toBeTruthy();
  });

  it("links mentions to code symbols from a paired code graph and records errors", async () => {
    const dir = await tmp();
    await writeFile(join(dir, "design.md"), "# Design\n\nOrderService.placeOrder validates the cart before reserving stock in InventoryClient.\n");
    const graph = new StaticCodeGraph([
      codeSymbol({ repo: "orders", kind: "class", fqn: "com.shop.OrderService", name: "OrderService", commit: "c1" }),
      codeSymbol({ repo: "orders", kind: "method", fqn: "com.shop.OrderService", name: "placeOrder", member: "placeOrder", params: "Cart", commit: "c1" }),
      codeSymbol({ repo: "orders", kind: "class", fqn: "com.shop.InventoryClient", name: "InventoryClient", commit: "c1" }),
    ]);
    const { store, svc } = await setup({ id: "s1", kind: "folder", name: "docs", route: "local", root: { path: dir } }, { codeGraphFor: async () => graph });
    const r = await svc.syncSource("s1");
    expect(r.codeRefs?.added).toBe(3);
    const seg = (await store.listSegments("p1"))[0]!;
    const mentions = await store.linksFrom([seg.id], ["MENTIONS"]);
    const refs = await store.listCodeRefs("p1");
    const names = mentions.map((l) => refs.find((c) => c.id === l.to)?.symbolKey.split("::").pop());
    expect(names).toEqual(expect.arrayContaining([expect.stringContaining("placeOrder"), "com.shop.InventoryClient"]));

    // Same commit: no rescan.
    expect((await svc.syncSource("s1")).codeRefs).toBeUndefined();

    await store.upsertSource({ ...(await store.getSource("s1"))!, root: { path: join(dir, "missing") } });
    await expect(svc.syncSource("s1")).rejects.toThrow();
    expect((await store.getSource("s1"))!.lastError).toBeTruthy();
  });

  it("maps commits to changed methods and tickets for an unpaired git source", async () => {
    const repo = await tmp("kg-repo-");
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "Ana", GIT_AUTHOR_EMAIL: "ana@x", GIT_COMMITTER_NAME: "Ana", GIT_COMMITTER_EMAIL: "ana@x" } }).toString();
    git("init", "-q", "-b", "main");
    const java = (body: string) => `package com.shop;\n\npublic class OrderService {\n  public void placeOrder(Cart cart) {\n    ${body}\n  }\n\n  public void cancel(String id) {\n    log(id);\n  }\n}\n`;
    await writeFile(join(repo, "OrderService.java"), java("reserve(cart);"));
    git("add", ".");
    git("commit", "-q", "-m", "initial import");
    const { store, svc } = await setup({ id: "g1", kind: "git", name: "orders", route: "local", root: { path: repo, repo: "orders" } });
    await store.upsertEntities([{ id: "t7", projectId: "p1", kind: "ticket", key: "ORD-7", name: "Validate carts" }]);
    const first = await svc.syncSource("g1");
    expect(first.codeRefs?.added).toBeGreaterThan(2);

    await writeFile(join(repo, "OrderService.java"), java("validate(cart);\n    reserve(cart);"));
    git("commit", "-q", "-am", "ORD-7 validate the cart before reserving");
    const second = await svc.syncSource("g1");
    expect(second.documents).toBe(1);
    const commitArt = (await store.listArtifacts("p1")).find((a) => a.title.startsWith("ORD-7"))!;
    const segs = await store.listSegmentsByArtifact(commitArt.id);
    const changes = await store.linksFrom(segs.map((s) => s.id), ["CHANGES"]);
    const refs = await store.listCodeRefs("p1");
    const changed = changes.map((l) => refs.find((c) => c.id === l.to)).filter(Boolean).map((c) => `${c!.kind}:${c!.symbolKey}`);
    expect(changed).toEqual(expect.arrayContaining([expect.stringMatching(/^method:.*placeOrder/)]));
    expect(changed.some((c) => c.includes("cancel"))).toBe(false);
    const tickets = await store.linksFrom([commitArt.id, ...segs.map((s) => s.id)], ["REFERENCES_TICKET"]);
    expect(tickets.map((l) => l.to)).toContain("t7");
  });
});

describe("job runner", () => {
  it("runs interactive work first and never two heavy jobs at once", async () => {
    const store = new MemoryStore();
    await store.init();
    const runner = new JobRunner(store, { concurrency: 3 });
    const order: string[] = [];
    let heavyNow = 0;
    let heavyMax = 0;
    const work = (label: string, heavy: boolean) => async (job: Job) => {
      order.push(`${label}:${job.payload["n"]}`);
      if (heavy) heavyMax = Math.max(heavyMax, ++heavyNow);
      await new Promise((r) => setTimeout(r, 10));
      if (heavy) heavyNow--;
      if (job.payload["fail"]) throw new Error("boom");
    };
    runner.on("media", work("media", true)).on("embed", work("embed", false));
    await runner.enqueue("p1", "media", { n: 1 }, PRIORITY.backfill);
    await runner.enqueue("p1", "media", { n: 2 }, PRIORITY.backfill);
    await runner.enqueue("p1", "media", { n: 3, fail: true }, PRIORITY.backfill);
    await runner.enqueue("p1", "embed", { n: 4 }, PRIORITY.interactive);
    await runner.drain();
    expect(order[0]).toBe("embed:4");
    expect(heavyMax).toBe(1);
    const jobs = await store.listJobs("p1");
    expect(jobs.filter((j) => j.state === "done")).toHaveLength(3);
    expect(jobs.find((j) => j.state === "failed")?.error).toBe("boom");
  });

  it("reclaims a sync left running by a killed process and runs it (D-086)", async () => {
    const store = new MemoryStore();
    await store.init();
    await store.upsertProject({ id: "p1", organizationId: "o1", name: "x", createdAt: now() });
    await store.upsertSource({ projectId: "p1", id: "s1", kind: "folder", name: "d", route: "local", root: {}, schedule: "manual", createdAt: now() });
    const source = (await store.getSource("s1"))!;
    // A first process claims the sync and dies without finishing it.
    const dead = new JobRunner(store);
    const queued = (await dead.enqueueSync(source))!;
    await store.claimJob({ heavyAllowed: true, at: new Date(Date.now() - 10 * 60_000).toISOString() });
    // While it looks running, no other sync for the source can be queued.
    expect(await dead.enqueueSync(source)).toBeUndefined();

    const ran: string[] = [];
    const runner = new JobRunner(store, { lease: { leaseMs: 60_000, retry: { maxAttempts: 3, backoffMs: 0 } } });
    runner.on("sync-source", async (job) => {
      ran.push(job.id);
    });
    await runner.drain();
    expect(ran).toEqual([queued.id]);
    const job = (await store.listJobs("p1")).find((j) => j.id === queued.id)!;
    expect(job).toMatchObject({ state: "done", attempts: 2 });
    expect(job.payload["lastError"]).toMatch(/interrupted/);
    expect(await runner.enqueueSync(source)).toBeDefined();
  });

  it("never takes a job from a live runner that keeps renewing its lease", async () => {
    const store = new MemoryStore();
    await store.init();
    const lease = { heartbeatMs: 10, leaseMs: 60, retry: { maxAttempts: 3, backoffMs: 0 } };
    const a = new JobRunner(store, { lease });
    const b = new JobRunner(store, { lease });
    const runs: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    a.on("embed", async () => {
      runs.push("a");
      await gate;
    });
    b.on("embed", async () => {
      runs.push("b");
    });
    const job = await a.enqueue("p1", "embed", {});
    expect(await a.tick()).toBe(1);
    // Well past the lease, the other runner keeps looking but finds nothing to take.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await b.reclaimStale();
      await b.tick();
    }
    release();
    await a.drain();
    expect(runs).toEqual(["a"]);
    expect((await store.listJobs("p1")).find((j) => j.id === job.id)).toMatchObject({ state: "done", attempts: 1 });
  });

  it("stops a job whose lease another process took, and its finish changes nothing", async () => {
    const store = new MemoryStore();
    await store.init();
    const runner = new JobRunner(store, { lease: { heartbeatMs: 10, leaseMs: 60_000, retry: { maxAttempts: 3, backoffMs: 60_000 } } });
    let aborted = false;
    runner.on("embed", async (_job, signal) => {
      await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
      aborted = signal.aborted;
    });
    const job = await runner.enqueue("p1", "embed", {});
    await runner.tick();
    // Another process decided this runner was dead (its clock, a long pause) and reclaimed the job.
    await store.reclaimStaleJobs({ staleBefore: new Date(Date.now() + 60_000).toISOString(), policy: { maxAttempts: 3, backoffMs: 60_000 } });
    await runner.drain();
    expect(aborted).toBe(true);
    const after = (await store.listJobs("p1")).find((j) => j.id === job.id)!;
    expect(after.state).toBe("queued");
    expect(after.notBefore).toBeDefined();
  });

  it("dedupes syncs and works out which sources are due", async () => {
    const store = new MemoryStore();
    await store.init();
    await store.upsertProject({ id: "p1", organizationId: "o1", name: "x", createdAt: now() });
    const base = { projectId: "p1", kind: "folder" as const, name: "d", route: "local" as const, root: {}, createdAt: now() };
    await store.upsertSource({ ...base, id: "a", schedule: "every 30m", lastSyncAt: new Date(Date.now() - 3_600_000).toISOString() });
    await store.upsertSource({ ...base, id: "b", schedule: "hourly", lastSyncAt: new Date().toISOString() });
    await store.upsertSource({ ...base, id: "c", schedule: "manual" });
    await store.upsertSource({ ...base, id: "d", schedule: "daily" });
    expect((await dueSources(store)).map((s) => s.id).sort()).toEqual(["a", "d"]);
    expect(scheduleInterval("every 2h")).toBe(7_200_000);
    expect(() => scheduleInterval("0 * * * *")).toThrow();
    const runner = new JobRunner(store);
    const src = (await store.getSource("a"))!;
    expect(await runner.enqueueSync(src)).toBeDefined();
    expect(await runner.enqueueSync(src)).toBeUndefined();
  });
});
