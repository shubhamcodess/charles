import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canSee, now, type Job, type Source } from "@kg/core";
import { HashingEmbedder, NativeConverter } from "@kg/inference";
import { SecretBox } from "@kg/config";
import { MemoryStore } from "@kg/store";
import { packsFrom, SourceCooldown } from "@kg/connectors";
import { StaticCodeGraph, codeSymbol } from "@kg/linking";
import { embedPending } from "../src/embed.js";
import { Ingestor, IngestRun, JobRunner, PRIORITY, SyncService, dueSources, previewSiteBinding, redactSecrets, scheduleInterval, segmentDocument, type SyncDeps } from "../src/index.js";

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
  it.each([false, true])("keeps the previous revision on failed inference without restoring access (restricted: %s)", async restricted => {
    let text = "Original queue recovery instructions.";
    let acl: string[] = [];
    const { svc, store, embedder } = await setup({ id: "revision", kind: "confluence", name: "Revision", route: "rest-token", root: {} }, {
      connectorFor: () => ({ kind: "confluence", async *sync() {
        yield { type: "document", doc: { externalId: "page:42", kind: "page", title: "Recovery", authors: [], acl,
          blocks: [{ headingPath: [], text }] } };
        yield { type: "cursor", cursor: text };
      } }),
    });
    await svc.syncSource("revision");
    const original = (await store.listArtifacts("p1"))[0]!;
    const segments = await store.listSegmentsByArtifact(original.id);
    const originalCursor = (await store.getSource("revision"))?.cursor;
    const embed = embedder.embed.bind(embedder);
    text = "Replacement queue recovery instructions.";
    if (restricted) acl = ["ops"];
    embedder.embed = async () => { throw new Error("inference offline"); };
    await expect(svc.syncSource("revision")).rejects.toThrow("inference offline");
    const retained = (await store.getArtifact(original.id))!;
    expect(retained.version).toBe(original.version);
    expect(canSee(retained, { principals: ["*"] })).toBe(!restricted);
    expect(await store.listSegmentsByArtifact(original.id, true)).toEqual(segments);
    expect((await store.getSource("revision"))?.cursor).toBe(originalCursor);
    embedder.embed = embed;
    expect(await svc.syncSource("revision")).toMatchObject({ embedded: 1, segmentsAdded: 1, segmentsRetracted: 1 });
    const current = (await store.getArtifact(original.id))!;
    expect(current.version).toBe(original.version + 1);
    expect(current.metadata?.ingestPending).toBeUndefined();
    expect(canSee(current, { principals: ["other"] })).toBe(!restricted);
    expect((await store.listSegmentsByArtifact(original.id)).map(segment => segment.text)).toEqual([text]);
    expect(await store.listSegmentsByArtifact(original.id, true)).toHaveLength(2);
    expect(await embedPending(store, embedder, "p1")).toBe(0);
  });
  it("transfers a changed page to a same-site source and ignores the former owner's deletion", async () => {
    let removed = false;
    const { svc, store } = await setup({ id: "original", kind: "confluence", name: "Original", route: "rest-token", root: { siteId: "wiki" } }, {
      connectorFor: source => ({ kind: "confluence", async *sync() {
        if (removed) yield { type: "deleted", externalId: "page:42" };
        else yield { type: "document", doc: { externalId: "page:42", kind: "page", title: "Runbook", authors: [],
          acl: source.id === "replacement" ? ["ops"] : [], blocks: [{ headingPath: [], text: "Keep the runbook." }] } };
      } }),
    });
    await store.upsertSource({ ...(await store.getSource("original"))!, id: "replacement" });
    await svc.syncSource("original");
    expect(await svc.syncSource("replacement")).toMatchObject({ embedded: 1, segmentsKept: 1 });
    removed = true;
    expect((await svc.syncSource("original")).tombstoned).toBe(0);
    const [current] = await store.listArtifacts("p1");
    expect(current).toMatchObject({ sourceId: "replacement", acl: ["ops"], status: "live" });
    expect((await store.listSegmentsByArtifact(current!.id))[0]?.sourceId).toBe("replacement");
  });
  it("recovers interrupted segment writes and publishes the cursor only after embedding", async () => {
    const { svc, store } = await setup({ id: "replay", kind: "confluence", name: "Replay", route: "rest-token", root: {} }, {
      connectorFor: () => ({ kind: "confluence", async *sync() {
        yield { type: "document", doc: { externalId: "page:42", kind: "page", title: "Replay", authors: [], blocks: [{ headingPath: [], text: "Recover the queue." }] } };
        yield { type: "cursor", cursor: "finished" };
      } }),
    });
    const write = store.upsertSegments.bind(store);
    store.upsertSegments = async () => { throw new Error("interrupted"); };
    await expect(svc.syncSource("replay")).rejects.toThrow("interrupted");
    expect((await store.getSource("replay"))?.cursor).toBeUndefined();
    store.upsertSegments = write;
    const report = await svc.syncSource("replay");
    expect(report.segmentsAdded).toBe(1);
    expect(await store.getSource("replay")).toMatchObject({ cursor: "finished", lastRun: { documents: 1, unchanged: 0 } });
  });
  it.each(["1", "9"])("repairs late Confluence pages without moving the listing cursor (day %s)", async day => {
    let moved = false;
    let unavailable = true;
    let repairs = 0;
    const page = (id: string) => ({ id, title: `Runbook ${id}`, space: { key: "OPS" },
      version: { when: `2026-01-0${id === "1" ? day : id}T00:00:00.000Z`, number: 1 }, body: { storage: { value: `<p>Runbook ${id}.</p>` } } });
    const { store, svc } = await setup({ id: "late", kind: "confluence", name: "Late", route: "rest-token", credentialId: "fixture",
      root: { baseUrl: "https://wiki.test", siteId: "wiki", space: "OPS", scopeMode: "space" } }, { fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/comment")) return Response.json({ results: [] });
      if (!url.searchParams.has("expand")) return Response.json({ results: [{ id: moved ? "1" : "2" }] });
      const query = url.searchParams.get("cql")!;
      if (query.includes("id in")) {
        expect(query).toBe('type = page and space = "OPS" and id in (1) order by id');
        repairs++;
        return Response.json({ results: unavailable ? [] : [page("1")] });
      }
      return Response.json({ results: moved ? [] : [page("2")] });
    } });
    await svc.syncSource("late");
    const cursor = (await store.getSource("late"))?.cursor;
    moved = true;
    await expect(svc.syncSource("late")).rejects.toThrow("Incomplete Confluence recovery");
    expect((await store.findArtifact("p1", "late", "page:2"))?.status).toBe("live");
    unavailable = false;
    expect(await svc.syncSource("late")).toMatchObject({ documents: 1, tombstoned: 1 });
    expect((await store.findArtifact("p1", "late", "page:1"))?.status).toBe("live");
    expect((await store.getSource("late"))?.cursor).toBe(cursor);
    expect(await svc.syncSource("late")).toMatchObject({ documents: 0, connectorFetches: 2 });
    const original = (await store.getSource("late"))!;
    await store.upsertSource({ ...original, id: "overlap", root: { ...original.root, scopeMode: "tree", pageId: "1" } });
    expect(await svc.syncSource("overlap")).toMatchObject({ documents: 0, connectorFetches: 2 });
    expect(repairs).toBe(2);
  });
  it.each([false, true])("resumes a Confluence space and rejects incomplete listings (changed total: %s)", async changed => {
    const key = SecretBox.generateKey();
    const reads: (string | null)[] = [];
    let incomplete = false;
    const fetch: typeof globalThis.fetch = async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.origin).toBe("https://wiki.test");
      const cursor = url.searchParams.get("cursor");
      if (url.pathname.endsWith("/comment")) return Response.json({ results: [] });
      if (!url.searchParams.has("expand")) {
        if (incomplete) return Response.json({ results: [{ id: "1" }], totalSize: 2 });
        if (cursor === "inventory") return Response.json({ results: [{ id: "2" }], totalSize: 2 });
        expect(cursor).toBeNull();
        return Response.json({ results: [{ id: "1" }], totalSize: 2, _links: { next: "?cursor=inventory" } });
      }
      if (incomplete) return Response.json({ results: [] });
      reads.push(cursor);
      if (reads.length === 2) return Response.json({}, { status: 400 });
      const id = cursor ? "1" : "2";
      return Response.json({ results: [{ id, title: `Runbook ${id}`, space: { key: "OPS" }, body: { storage: { value: "<p>Recover orders.</p>" } },
        version: { when: `2026-01-0${id}T00:00:00.000Z`, number: 1 } }], totalSize: changed && cursor ? 3 : 2,
        ...(cursor ? {} : { _links: { next: "https://other.test/path?cursor=opaque%2Bpage" } }) });
    };
    const { svc, store, embedder } = await setup({ id: "space", kind: "confluence", name: "Space", route: "rest-token",
      root: { baseUrl: "https://wiki.test", space: "OPS", scopeMode: "space" } }, { fetch, checkpointBox: new SecretBox(key) });
    await expect(svc.syncSource("space")).rejects.toThrow("continuation failed");
    const pending = await store.getSource("space");
    expect(pending?.encryptedBackfill).toBeTruthy();
    expect(pending?.cursor).toBeUndefined();
    expect(JSON.stringify(pending)).not.toContain("opaque");
    const restarted = new SyncService({ store, fetch, embedder, checkpointBox: new SecretBox(key), packs: packsFrom([]),
      converters: [], mirrorsDir: await tmp(), secrets: { revealSecret: async () => "", updateSecret: async () => {} } });
    if (changed) {
      await expect(restarted.syncSource("space")).rejects.toThrow("Incomplete Confluence listing");
      const failed = await store.getSource("space");
      expect(failed?.encryptedBackfill).toBeUndefined();
      expect(failed?.cursor).toBeUndefined();
      expect(failed?.lastSyncAt).toBeUndefined();
      return;
    }
    await restarted.syncSource("space");
    expect(reads).toEqual([null, "opaque+page", "opaque+page"]);
    const completed = await store.getSource("space");
    expect(completed?.encryptedBackfill).toBeUndefined();
    expect(JSON.parse(completed!.cursor!).lastModified).toBe("2026-01-02T00:00:00.000Z");
    incomplete = true;
    await expect(restarted.syncSource("space")).rejects.toThrow("Incomplete Confluence listing");
    expect((await store.listArtifacts("p1")).filter(page => page.status === "live")).toHaveLength(2);
    expect((await store.getSource("space"))?.cursor).toBe(completed?.cursor);
  });
  it.each([false, true])("resumes an encrypted Jira Cloud backfill after restart (expired: %s)", async expired => {
    const tokens: (string | null)[] = [];
    const key = SecretBox.generateKey();
    const fetch: typeof globalThis.fetch = async input => {
      const token = new URL(input instanceof Request ? input.url : String(input)).searchParams.get("nextPageToken");
      tokens.push(token);
      if (tokens.length === 2 || (expired && tokens.length === 3)) return Response.json({ error: "interrupted" }, { status: 400 });
      return Response.json({ issues: [{ key: token ? "OPS-1" : "OPS-2", fields: { summary: "Recover orders", security: null,
        updated: token ? "2026-01-01T00:00:00.000Z" : "2026-01-02T00:00:00.000Z", comment: { total: 0, comments: [] } },
        changelog: { total: 0, histories: [] } }], ...(token ? { isLast: true } : { nextPageToken: "next-opaque-page" }) });
    };
    const { svc, store, embedder } = await setup({ id: "cloud", kind: "jira", name: "Cloud", route: "rest-token",
      root: { baseUrl: "https://example.atlassian.net", jql: "project = OPS" } }, { fetch, checkpointBox: new SecretBox(key) });
    await expect(svc.syncSource("cloud")).rejects.toThrow();
    const pending = await store.getSource("cloud");
    expect(pending?.encryptedBackfill).toBeTruthy();
    expect(pending?.cursor).toBeUndefined();
    expect(pending?.lastSyncAt).toBeUndefined();
    expect(JSON.stringify(pending)).not.toContain("next-opaque-page");
    expect(await embedPending(store, embedder, "p1")).toBe(0);
    if (!expired) {
      const box = new SecretBox(key);
      const legacy = JSON.parse(box.decrypt(pending!.encryptedBackfill!));
      delete legacy.startedAt;
      await store.upsertSource({ ...pending!, encryptedBackfill: box.encrypt(JSON.stringify(legacy)) });
      await expect(svc.syncSource("cloud", { backfillDelta: true })).rejects.toThrow("No valid paused backfill");
    }
    const restarted = new SyncService({ store, fetch, embedder, checkpointBox: new SecretBox(key), packs: packsFrom([]),
      converters: [], mirrorsDir: await tmp(), secrets: { revealSecret: async () => "", updateSecret: async () => {} } });
    if (expired) {
      await expect(restarted.syncSource("cloud")).rejects.toThrow("continuation rejected");
      expect((await store.getSource("cloud"))?.encryptedBackfill).toBeUndefined();
    }
    await restarted.syncSource("cloud");
    expect(tokens).toEqual([null, "next-opaque-page", "next-opaque-page", ...(expired ? [null, "next-opaque-page"] : [])]);
    expect(await store.listArtifacts("p1")).toHaveLength(2);
    const complete = await store.getSource("cloud");
    expect(complete?.encryptedBackfill).toBeUndefined();
    expect(JSON.parse(complete!.cursor!).updated).toBe("2026-01-02T00:00:00.000Z");
  });
  it.each(["jira", "confluence"] as const)("polls %s changes without advancing paused backfill or replaying stale content", async kind => {
    const box = new SecretBox(SecretBox.generateKey());
    const queries: string[] = [];
    let interrupted = false;
    let failDelta = false;
    let inventories = 0;
    const { store, svc } = await setup({ id: "paused", kind, name: "Paused", route: "rest-token",
      root: { baseUrl: "https://example.atlassian.net", jql: "project = OPS", space: "OPS", scopeMode: "space" } }, {
      checkpointBox: box, fetch: async input => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/comment")) return Response.json({ results: [] });
        if (kind === "confluence" && !url.searchParams.has("expand")) {
          inventories++;
          return Response.json({ results: [{ id: "1" }, { id: "2" }] });
        }
        const query = url.searchParams.get(kind === "jira" ? "jql" : "cql")!;
        const token = url.searchParams.get(kind === "jira" ? "nextPageToken" : "cursor");
        const delta = query.includes(">=");
        if (delta) {
          expect(token).toBeNull();
          queries.push(query);
          if (failDelta) return Response.json({}, { status: 400 });
        } else if (token && !interrupted) {
          interrupted = true;
          return Response.json({}, { status: 400 });
        }
        const id = delta || token ? "1" : "2";
        const title = delta ? "Fresh" : "Old";
        const updated = delta ? "2026-01-03T10:00:00.000+10:00" : "2026-01-01T00:00:00.000Z";
        const more = !delta && !token;
        if (kind === "jira") return Response.json({ issues: [{ key: `OPS-${id}`, fields: { summary: title, updated, security: null } }],
          ...(more ? { nextPageToken: "second" } : { isLast: true }) });
        return Response.json({ results: [{ id, title, space: { key: "OPS" }, version: { number: 1, when: updated },
          body: { storage: { value: `<p>${title}</p>` } } }], ...(more ? { _links: { next: "?cursor=second" } } : {}) });
      },
    });
    const poll = () => svc.syncSource("paused", { backfillDelta: true });
    await expect(poll()).rejects.toThrow("paused REST backfill");
    await expect(svc.syncSource("paused")).rejects.toThrow();
    const pending = (await store.getSource("paused"))!;
    const saved = JSON.parse(box.decrypt(pending.encryptedBackfill!));
    expect(Date.parse(saved.startedAt)).toBeLessThanOrEqual(Date.now());
    saved.startedAt = "2026-01-02T00:00:00.000Z";
    const before = { ...pending, encryptedBackfill: box.encrypt(JSON.stringify(saved)) };
    await store.upsertSource(before);
    expect((await poll()).documents).toBe(1);
    const after = (await store.getSource("paused"))!;
    expect({ ...after, encryptedBackfill: before.encryptedBackfill }).toEqual(before);
    expect(JSON.parse(box.decrypt(after.encryptedBackfill!))).toMatchObject({ token: "second", newest: saved.newest,
      startedAt: saved.startedAt, expires: saved.expires, deltaSince: "2026-01-03T00:00:00.000Z" });
    expect(inventories).toBe(0);
    failDelta = true;
    await expect(poll()).rejects.toThrow();
    expect(queries[1]).toContain("2026-01-02");
    expect(await store.getSource("paused")).toEqual(after);
    await svc.syncSource("paused");
    expect((await store.getSource("paused"))?.encryptedBackfill).toBeUndefined();
    expect((await store.listArtifacts("p1")).some(artifact => artifact.title.includes("Fresh"))).toBe(true);
    if (kind === "jira") expect(await store.listEntities("p1", ["ticket"])).toContainEqual(expect.objectContaining({ key: "OPS-1", name: "Fresh" }));
    expect(inventories).toBe(kind === "jira" ? 0 : 1);
  });
  it("reprocesses unchanged content on a transform upgrade and publishes the fingerprint only on success", async () => {
    const cursors: (string | undefined)[] = [];
    let interrupted = false;
    const { store, svc } = await setup({ id: "upgrade", kind: "jira", name: "Upgrade", route: "rest-token", root: {} }, {
      connectorFor: () => ({ kind: "jira", async *sync(_ctx, cursor) {
        cursors.push(cursor);
        if (interrupted) throw new Error("interrupted upgrade");
        yield { type: "document", doc: { externalId: "issue:OPS-1", kind: "issue", title: "Orders", authors: [],
          blocks: [{ headingPath: [], text: "Keep this text unchanged." }] } };
        yield { type: "cursor", cursor: "complete" };
      } }),
    });
    expect((await svc.syncSource("upgrade")).embedded).toBe(1);
    const source = (await store.getSource("upgrade"))!;
    const original = (await store.listArtifacts("p1"))[0]!;
    expect(source.processingFingerprint).toBeTruthy();
    await store.upsertSource({ ...source, cursor: "old", processingFingerprint: "previous" });
    await store.upsertArtifact({ ...original, metadata: { ...original.metadata, processingFingerprint: "previous" } });
    await store.upsertSource({ ...source, id: "overlap", processingFingerprint: "previous" });
    expect(await svc.syncSource("overlap")).toMatchObject({ unchanged: 1, embedded: 0 });
    expect((await store.getArtifact(original.id))?.sourceId).toBe("upgrade");
    interrupted = true;
    await expect(svc.syncSource("upgrade")).rejects.toThrow("interrupted upgrade");
    expect(await store.getSource("upgrade")).toMatchObject({ cursor: "old", processingFingerprint: "previous" });
    interrupted = false;
    expect(await svc.syncSource("upgrade")).toMatchObject({ unchanged: 0, embedded: 0, segmentsKept: 1 });
    expect(await store.getArtifact(original.id)).toMatchObject({ version: original.version + 1,
      metadata: { processingFingerprint: source.processingFingerprint } });
    expect(await svc.syncSource("upgrade")).toMatchObject({ unchanged: 1, embedded: 0 });
    expect(cursors).toEqual([undefined, undefined, undefined, undefined, "complete"]);
  });
  it("resumes a bounded model rebuild after cancellation without reading the source", async () => {
    let reads = 0;
    const { svc, store, embedder } = await setup({ id: "model", kind: "confluence", name: "Model", route: "rest-token", root: {} }, {
      connectorFor: () => ({ kind: "confluence", async *sync() {
        reads++;
        for (const title of ["Orders", "Payments", "Retries"]) {
          yield { type: "document", doc: { externalId: title, kind: "page", title, authors: [], blocks: [{ headingPath: [], text: `${title} queue recovery.` }] } };
        }
        yield { type: "cursor", cursor: "complete" };
      } }),
    });
    expect((await svc.syncSource("model")).embedded).toBe(3);
    const replacement = new HashingEmbedder(128);
    expect(await embedPending(store, replacement, "p1", { max: 0 })).toBe(0);
    expect(await embedPending(store, replacement, "p1", { max: 1 })).toBe(1);
    const controller = new AbortController();
    const original = replacement.embed.bind(replacement);
    replacement.embed = async (...args) => {
      controller.abort();
      return original(...args);
    };
    await expect(embedPending(store, replacement, "p1", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    replacement.embed = async () => [];
    await expect(embedPending(store, replacement, "p1")).rejects.toThrow("Invalid document embedding batch");
    expect(await embedPending(store, new HashingEmbedder(128), "p1")).toBe(2);
    expect(await embedPending(store, new HashingEmbedder(128), "p1")).toBe(0);
    expect(await embedPending(store, embedder, "p1")).toBe(0);
    expect(reads).toBe(1);
    expect((await store.getSource("model"))?.cursor).toBe("complete");
  });
  it("reads an opted-in pilot transiently without advancing sync state", async () => {
    const paths: string[] = [];
    const { store, svc } = await setup({ id: "direct", name: "Direct", kind: "confluence", route: "rest-token", credentialId: "fixture", cursor: "bulk",
      root: { liveRead: "true", scopeMode: "single", pageId: "42", baseUrl: "https://wiki.test" } }, { fetch: async (input) => {
        paths.push(new URL(String(input)).pathname);
        return Response.json({ id: "42", title: "Runbook", body: { storage: { value: "<p>Hold the queue.</p>" } } });
      } });
    const signal = new AbortController().signal;
    const source = (await store.getSource("direct"))!;
    expect(await svc.readPilot("wrong", source.id, "42", signal)).toBeUndefined();
    expect(await svc.readPilot(source.projectId, source.id, "43", signal)).toBeUndefined();
    const result = await svc.readPilot(source.projectId, source.id, "42", signal);
    expect(result?.attempts).toBe(1);
    expect(paths).toEqual(["/rest/api/content/42"]);
    expect(await result!.store.listArtifacts(source.projectId)).toHaveLength(1);
    expect(await store.listArtifacts(source.projectId)).toEqual([]);
    expect(await store.getSource(source.id)).toEqual(source);
    const page = (await result!.store.listArtifacts(source.projectId))[0]!;
    const stale = { ...page, visibility: "confirmed_project_visible" as const, metadata: { processingFingerprint: "old" } };
    for (const blocked of [{ ...stale, status: "deleted" as const }, { ...stale, visibility: "unknown" as const },
      { ...stale, acl: ["ops"] }, { ...stale, metadata: { ingestPending: true } }, { ...stale, sourceId: "other" }]) {
      await store.upsertArtifact(blocked);
      expect(await svc.readPilot(source.projectId, source.id, "42", signal, true)).toBeUndefined();
    }
    expect(paths).toHaveLength(1);
    await store.upsertArtifact(stale);
    expect((await svc.readPilot(source.projectId, source.id, "42", signal, true))?.attempts).toBe(1);
    expect(paths).toHaveLength(2);
    expect(await store.getArtifact(page.id)).toEqual(stale);
  });
  it("refreshes exactly one page without advancing the bulk cursor or following links", async () => {
    const requests: string[] = [];
    const { store, svc } = await setup({ id: "pilot", name: "Pilot", kind: "confluence", route: "rest-token", cursor: "bulk-cursor",
      root: { scopeMode: "single", pageId: "123", space: "OPS", baseUrl: "https://site.test" } }, {
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        requests.push(path);
        if (path.endsWith("/child/comment")) return Response.json({ results: [] });
        return Response.json({ id: "123", title: "Pilot", space: { key: "OPS" }, body: { storage: { value: '<p>See <a href="https://site.test/pages/456">child</a>.</p>' } } });
      },
    });
    expect((await svc.syncSource("pilot")).documents).toBe(1);
    expect((await svc.syncSource("pilot", { full: true })).embedded).toBe(0);
    const paths = ["/rest/api/content/123", "/rest/api/content/123/child/comment"];
    expect(requests).toEqual([...paths, ...paths]);
    const source = (await store.getSource("pilot"))!;
    expect(source.cursor).toBe("bulk-cursor");
    await store.upsertSource({ ...source, root: { ...source.root, space: "OTHER" } });
    await expect(svc.syncSource("pilot")).rejects.toThrow(/scope/);
    await store.upsertSource({ ...source, root: { ...source.root, pageId: "" } });
    await expect(svc.syncSource("pilot")).rejects.toThrow(/page id/);
    expect(requests).toHaveLength(5);
  });

  it("shares throttling across sources and defers only the current job claim", async () => {
    let requests = 0;
    const { store, svc } = await setup({ id: "one", kind: "jira", route: "rest-token", name: "One",
      root: { baseUrl: "https://site.test", jql: "project = OPS" } }, {
      fetch: async () => {
        requests++;
        return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      },
    });
    const first = (await store.getSource("one"))!;
    await store.upsertSource({ ...first, id: "two", kind: "confluence", root: { baseUrl: "https://site.test/wiki", space: "OPS" } });
    const start = Date.now();
    await expect(svc.syncSource("one")).rejects.toBeInstanceOf(SourceCooldown);
    expect((await store.getSource("one"))?.lastError).toBeUndefined();
    await expect(svc.syncSource("two")).rejects.toBeInstanceOf(SourceCooldown);
    expect(requests).toBe(1);
    const runner = new JobRunner(store);
    runner.on("sync-source", async () => { await svc.syncSource("one"); });
    await runner.enqueueSync(first);
    await runner.drain();
    const [job] = await store.listJobs(first.projectId);
    expect(job?.state).toBe("queued");
    expect(job?.attempts).toBe(0);
    expect(Date.parse(job!.notBefore!)).toBeGreaterThanOrEqual(start + 120_000);
    expect(await store.claimJob({ heavyAllowed: true })).toBeUndefined();
    const reclaimed = await store.claimJob({ heavyAllowed: true, at: job!.notBefore! });
    expect(reclaimed?.id).toBe(job!.id);
    expect(await store.deferJob(job!.id, "expired", job!.notBefore!)).toBe(false);
    expect(requests).toBe(1);
  });

  it("records a malformed site address as the source's error instead of throwing before the sync", async () => {
    const { store, svc } = await setup({ id: "bad", kind: "confluence", route: "rest-token", name: "Bad",
      root: { baseUrl: "not a url", space: "OPS" } }, { fetch: async () => { throw new TypeError("Invalid URL"); } });
    await expect(svc.syncSource("bad")).rejects.toThrow();
    expect((await store.getSource("bad"))?.lastError).toBeTruthy();
  });

  it("isolates identical issue keys by site and previews collisions without moving records", async () => {
    const { store } = await setup({ id: "east", kind: "jira", name: "East", route: "rest-token", root: { siteId: "east" } });
    const east = (await store.getSource("east"))!;
    const west = { ...east, id: "west", root: { siteId: "west" } };
    await store.upsertSource(west);
    const ingestor = new Ingestor(store);
    const run = await IngestRun.open(store, east.projectId);
    for (const source of [east, west]) {
      await ingestor.apply(run, source, { type: "entities", entities: [{ kind: "ticket", key: "OPS-7", name: source.id }] });
      const result = await ingestor.ingest(run, source, {
        kind: "issue", externalId: "issue:OPS-7", title: source.id, authors: [], metadata: { key: "OPS-7" },
        blocks: [{ headingPath: [], text: source.id }],
      });
      const ticket = (await store.listEntities(east.projectId, ["ticket"])).find((entity) => entity.siteId === source.id);
      expect(ticket).toBeDefined();
      expect((await store.linksFrom([result.artifactId], ["DESCRIBES"]))[0]?.to).toBe(ticket!.id);
    }
    expect(await previewSiteBinding(store, east, "west")).toMatchObject([{ collision: true }]);
    expect(await store.listArtifacts(east.projectId)).toHaveLength(2);
    expect(await store.listEntities(east.projectId, ["ticket"])).toHaveLength(2);
    const legacy = { ...east, id: "legacy", root: {} };
    const sibling = { ...legacy, id: "sibling" };
    await store.upsertSource(legacy);
    await store.upsertSource(sibling);
    await ingestor.ingest(run, sibling, { kind: "issue", externalId: "issue:OPS-7", title: "Old ticket", authors: [], blocks: [] });
    expect(await previewSiteBinding(store, legacy, "new-site")).toMatchObject([{ ambiguous: true, sourceId: "sibling" }]);
  });

  it("separates scheduled local content deltas from inventory without postponing reconciliation", async () => {
    let inventories = 0;
    let day = 1;
    const { store, svc } = await setup({ id: "scheduled", name: "Scheduled", kind: "confluence", route: "rest-token",
      root: { baseUrl: "https://wiki.test", space: "OPS", scopeMode: "space", inventoryIntervalMinutes: "60" } }, {
      fetch: async input => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/comment")) return Response.json({ results: [] });
        if (!url.searchParams.has("expand")) {
          inventories++;
          return Response.json({ results: [{ id: "1" }] });
        }
        return Response.json({ results: [{ id: "1", title: "Ops", space: { key: "OPS" },
          body: { storage: { value: `<p>Page revision ${day}</p>` } }, version: { number: day, when: `2026-01-0${day}T00:00:00Z` } }] });
      },
    });
    const scheduled = { localScheduled: true };
    await svc.syncSource("scheduled", scheduled);
    expect(inventories).toBe(1);
    const first = (await store.getSource("scheduled"))!;
    expect(first.lastInventoryAt).toBeTruthy();
    day++;
    expect(await svc.syncSource("scheduled", scheduled)).toMatchObject({ connectorFetches: 2, embedded: 1 });
    const delta = (await store.getSource("scheduled"))!;
    expect(delta.cursor).not.toBe(first.cursor);
    expect(delta.lastInventoryAt).toBe(first.lastInventoryAt);
    expect(inventories).toBe(1);
    await svc.syncSource("scheduled");
    await svc.syncSource("scheduled", { ...scheduled, full: true });
    expect(inventories).toBe(3);
    await store.upsertSource({ ...(await store.getSource("scheduled"))!, lastInventoryAt: new Date(0).toISOString() });
    await svc.syncSource("scheduled", scheduled);
    expect(inventories).toBe(4);
    for (const filter of [{ label: "ops" }, { cql: 'title ~ "Ops"' }]) {
      const current = (await store.getSource("scheduled"))!;
      await store.upsertSource({ ...current, root: { ...first.root, ...filter } });
      await svc.syncSource("scheduled", scheduled);
    }
    expect(inventories).toBe(6);
    await store.upsertSource({ ...(await store.getSource("scheduled"))!, root: first.root });
    const runner = new JobRunner(store);
    const automatic = await runner.enqueueSync(first, PRIORITY.scheduled, false, true);
    const manual = await runner.enqueueSync(first, PRIORITY.interactive);
    expect(manual?.payload.afterJobId).toBe(automatic?.id);
    expect(await runner.enqueueSync(first, PRIORITY.interactive)).toBeUndefined();
    const claimed = (await store.claimJob({ heavyAllowed: true }))!;
    expect(claimed.id).toBe(automatic?.id);
    expect(await store.claimJob({ heavyAllowed: true })).toBeUndefined();
    await svc.syncSource("scheduled", { localScheduled: claimed.payload.scheduled === true });
    expect(inventories).toBe(6);
    await store.finishJob(claimed.id, "done", undefined, claimed.claimId);
    const followup = (await store.claimJob({ heavyAllowed: true }))!;
    expect(followup.id).toBe(manual?.id);
    await svc.syncSource("scheduled", { localScheduled: followup.payload.scheduled === true });
    expect(inventories).toBe(7);
  });
  it("measures Confluence reads and skips unchanged embeddings on a second sync", async () => {
    const calls: string[] = [];
    const searches: string[] = [];
    const page = {
      id: "123", title: "Inventory retries", space: { key: "OPS" },
      version: { number: 1, when: "2026-12-10T10:00:00Z" },
      body: { storage: { value: "<p>Queue failed inventory items for manual review.</p>" } },
    };
    let includeRestrictions = false;
    const { store, svc } = await setup({
      id: "wiki", kind: "confluence", name: "Operations", route: "rest-token",
      root: { baseUrl: "https://wiki.example.test", space: "OPS", deployment: "dc" },
    }, {
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === "/rest/api/content/123/child/comment") {
          calls.push("comments");
          return Response.json({ results: [] });
        }
        expect(url.pathname).toBe("/rest/api/content/search");
        const cql = url.searchParams.get("cql") ?? "";
        const expanded = cql.endsWith("order by lastmodified desc");
        if (expanded) searches.push(cql);
        else expect(cql).toMatch(/order by id$/);
        expect(url.searchParams.has("expand")).toBe(expanded);
        calls.push(expanded ? "pages" : "inventory");
        const restrictions = { read: { restrictions: { user: { results: [] }, group: { results: [] } } } };
        const record = includeRestrictions ? { ...page, restrictions } : page;
        return Response.json({ results: [expanded ? record : { id: page.id }], size: 1 });
      },
    });
    const first = await svc.syncSource("wiki");
    expect(first.embedded).toBeGreaterThan(0);
    expect(first.connectorFetches).toBe(3);
    expect(calls.splice(0).sort()).toEqual(["comments", "inventory", "pages"]);
    const second = await svc.syncSource("wiki");
    expect(second).toMatchObject({ unchanged: 1, embedded: 0, segmentsAdded: 0 });
    expect(second.connectorFetches).toBe(3);
    expect(calls.sort()).toEqual(["comments", "inventory", "pages"]);
    expect(searches[0]).not.toContain("lastmodified >=");
    expect(searches[1]).toContain('lastmodified >= "2026-12-09"');
    const [unknown] = await store.listArtifacts("p1");
    expect(unknown?.visibility).toBe("unknown");
    expect(canSee(unknown!, { principals: ["*"] })).toBe(false);
    expect(canSee(unknown!, undefined)).toBe(true);
    includeRestrictions = true;
    expect(await svc.syncSource("wiki")).toMatchObject({ unchanged: 0, embedded: 0 });
    const restored = await store.getArtifact(unknown!.id);
    expect(restored?.version).toBe(2);
    expect(restored?.metadata?.partialFields).toBeUndefined();
    includeRestrictions = false;
    expect(await svc.syncSource("wiki")).toMatchObject({ unchanged: 0, embedded: 0 });
    expect((await store.getArtifact(unknown!.id))?.visibility).toBe("unknown");
  });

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
