import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { now, type Segment } from "@kg/core";
import { HashingEmbedder, NativeConverter, SidecarMedia, SidecarVision, SubtitleTranscriber, type TranscriptPiece, type Transcriber } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { packsFrom, type CanonicalDocument } from "@kg/connectors";
import { JobRunner, MediaExpander, PRIORITY, SyncService, blobPath, buildMoments, dedupeKeyframes, hamming, momentText, type MediaRetryPolicy } from "../src/index.js";

const tmp = (p: string) => mkdtemp(join(tmpdir(), p));
const piece = (start: number, end: number, text: string, speaker?: string): TranscriptPiece => ({ start, end, text, ...(speaker ? { speaker } : {}) });
const vtt = (cues: Array<[number, number, string, string]>) =>
  `WEBVTT\n\n${cues.map(([a, b, who, text]) => `${ts(a)} --> ${ts(b)}\n<v ${who}>${text}</v>`).join("\n\n")}\n`;
const ts = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;

class CountingTranscriber implements Transcriber {
  readonly model = "counting";
  calls = 0;
  private inner = new SubtitleTranscriber();
  async transcribe(path: string) {
    this.calls++;
    return this.inner.transcribe(path);
  }
}

/** Fails for files whose name contains `failOn` until `failures` calls have failed. */
class FlakyTranscriber implements Transcriber {
  readonly model = "flaky";
  private inner = new SubtitleTranscriber();
  constructor(private failOn: string, public failures: number) {}
  async transcribe(path: string) {
    if (path.includes(this.failOn) && this.failures > 0) {
      this.failures--;
      throw new Error("worker unavailable");
    }
    return this.inner.transcribe(path);
  }
}

describe("moments", () => {
  it("cuts at a speaker change or a pause once 30 seconds long, and always by 90", () => {
    const m = buildMoments([
      piece(0, 10, "a", "Asha"), piece(10, 20, "b", "Asha"), piece(20, 25, "c", "Ravi"), // change before 30 s: kept together
      piece(25, 35, "d", "Ravi"), piece(35, 40, "e", "Asha"), // change after 30 s: cut
      piece(40, 60, "f", "Asha"), piece(60, 80, "g", "Asha"), piece(80, 100, "h", "Asha"), piece(100, 120, "i", "Asha"), piece(120, 140, "j", "Asha"), // one speaker: cut at 90
      piece(141, 145, "k", "Asha"), // short tail joins
    ]);
    expect(m.map((x) => x.map((p) => p.text).join(""))).toEqual(["abcd", "efghi", "jk"]);
    expect(momentText(m[0]!)).toBe("Asha: a b\nRavi: c d");
    const pauses = buildMoments([piece(0, 31, "a"), piece(34, 40, "b"), piece(40, 45, "c")]);
    expect(pauses.map((x) => x.length)).toEqual([1, 2]);
  });

  it("keeps one copy of repeated slides", () => {
    expect(hamming("ff00", "fe00")).toBe(1);
    const frames = [
      { time: 30, imagePath: "b", phash: "f0f0f0f0f0f0f0f0" },
      { time: 0, imagePath: "a", phash: "f0f0f0f0f0f0f0f1" },
      { time: 60, imagePath: "c", phash: "0f0f0f0f0f0f0f0f" },
    ];
    expect(dedupeKeyframes(frames).map((f) => f.imagePath)).toEqual(["a", "c"]);
  });
});

async function fixture() {
  const dataDir = await tmp("kg-data-");
  const folder = await tmp("kg-media-");
  const frames = await tmp("kg-frames-");
  // An architecture diagram as a picture.
  await writeFile(join(folder, "checkout-architecture.png"), "png-bytes-1");
  await writeFile(join(folder, "checkout-architecture.png.json"), JSON.stringify({
    kind: "architecture-diagram", caption: "Checkout services and the events between them", labels: ["OrderService", "PaymentGateway", "Kafka"],
    nodes: ["OrderService", "PaymentGateway"], edges: [{ from: "OrderService", to: "PaymentGateway", label: "POST /payments" }], ocrText: "",
  }));
  // A recorded design review: two speakers, about two and a half minutes.
  await writeFile(join(folder, "design-review.m4a"), "audio-bytes");
  await writeFile(join(folder, "design-review.vtt"), vtt([
    [0, 20, "Asha", "The payment retries are timing out under load."],
    [20, 40, "Asha", "We looked at moving the retry queue out of the order service."],
    [40, 70, "Ravi", "Kafka gives us replay, and the team already runs it."],
    [70, 100, "Ravi", "RabbitMQ would be one more thing to operate."],
    [100, 130, "Asha", "Okay, let's go with Kafka for payment retries."],
    [130, 150, "Asha", "Ravi will write the decision record this week."],
  ]));
  // A screen recording: a slide shown twice, a webcam frame, then a terminal.
  await writeFile(join(folder, "demo.mp4"), "video-bytes");
  await writeFile(join(folder, "demo.vtt"), vtt([[0, 40, "Ravi", "This is the retry flow we agreed on last week."], [40, 80, "Ravi", "Now the consumer picks the message up again after the backoff."]]));
  const frame = async (name: string, desc: object, ocr?: string) => {
    const p = join(frames, name);
    await writeFile(p, `frame-${name}`);
    await writeFile(`${p}.json`, JSON.stringify(desc));
    if (ocr) await writeFile(`${p}.txt`, ocr);
    return p;
  };
  const keyframes = [
    { time: 2, imagePath: await frame("f1.png", { kind: "slide", caption: "Retry flow through Kafka", labels: ["payment-retry topic"] }), phash: "a0a0a0a0a0a0a0a0" },
    { time: 15, imagePath: await frame("f2.png", { kind: "slide", caption: "Retry flow through Kafka" }), phash: "a0a0a0a0a0a0a0a1" },
    { time: 30, imagePath: await frame("f3.png", { kind: "photo", caption: "A person at a desk" }), phash: "0f0f0f0f0f0f0f0f" },
    { time: 50, imagePath: await frame("f4.png", { kind: "screenshot", caption: "Terminal" }, "$ kafka-console-consumer --topic payment-retry"), phash: "ffff0000ffff0000" },
  ];
  await writeFile(join(folder, "demo.mp4.keyframes.json"), JSON.stringify(keyframes));
  return { dataDir, folder };
}

async function setup(defer = false) {
  const { dataDir, folder } = await fixture();
  const store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o1", name: "Org", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o1", name: "Orders", createdAt: now() });
  await store.upsertSource({ id: "s1", kind: "folder", name: "Recordings", root: { path: folder }, schedule: "manual", projectId: "p1", createdAt: now() });
  const transcriber = new CountingTranscriber();
  const media = new MediaExpander({ processor: new SidecarMedia(), transcriber, vision: new SidecarVision(), dataDir, workDir: join(dataDir, "media-work"), readFrom: "original" });
  const queued: Array<{ sourceId: string; doc: CanonicalDocument }> = [];
  const svc = new SyncService({
    store, embedder: new HashingEmbedder(64), packs: packsFrom([]), converters: [new NativeConverter()], mirrorsDir: join(dataDir, "mirrors"),
    secrets: { revealSecret: async () => "", updateSecret: async () => {} }, media,
    ...(defer ? { deferMedia: async (_p: string, payload: { sourceId: string; doc: CanonicalDocument }) => void queued.push(payload) } : {}),
  });
  return { store, svc, transcriber, dataDir, folder, queued };
}

const byKind = async (store: MemoryStore, kind: string): Promise<Segment[]> => {
  const a = (await store.listArtifacts("p1")).find((x) => x.kind === kind)!;
  return (await store.listSegmentsByArtifact(a.id)).sort((x, y) => x.ordinal - y.ordinal);
};

describe("media sync", () => {
  it("reads pictures, recordings and screen recordings into cited segments", async () => {
    const { store, svc, transcriber, dataDir } = await setup();
    const report = await svc.syncSource("s1");
    expect(report.media).toEqual({ queued: 0, expanded: 3, unchanged: 0 });

    const image = await byKind(store, "image");
    expect(image).toHaveLength(1);
    expect(image[0]!.modality).toBe("image");
    expect(image[0]!.text).toContain("Architecture diagram: Checkout services");
    expect(image[0]!.text).toContain("OrderService calls PaymentGateway with POST /payments.");
    expect(existsSync(blobPath(dataDir, image[0]!.blob!))).toBe(true);

    const audio = await byKind(store, "audio");
    expect(audio.map((s) => s.modality)).toEqual(["transcript", "transcript", "transcript"]);
    expect(audio.map((s) => [s.locator.timeStart, s.locator.timeEnd])).toEqual([[0, 40], [40, 100], [100, 150]]);
    expect(audio[2]!.text).toBe("Asha: Okay, let's go with Kafka for payment retries. Ravi will write the decision record this week.");
    const art = (await store.listArtifacts("p1")).find((a) => a.kind === "audio")!;
    expect(art.blob).toMatch(/^blobs\/sha256\/..\/[0-9a-f]{64}\.m4a$/);

    const video = await byKind(store, "video");
    // The repeated slide and the webcam frame are left out; reading order follows the recording.
    expect(video.map((s) => [s.modality, s.locator.timeStart])).toEqual([["transcript", 0], ["frame", 2], ["frame", 50]]);
    expect(video[1]!.text).toBe("Slide: Retry flow through Kafka\nLabels: payment-retry topic.");
    expect(video[2]!.text).toBe("Screenshot: Terminal\nText in the picture:\n$ kafka-console-consumer --topic payment-retry");
    expect(video[2]!.blob).toBeDefined();

    // A full sync of unchanged files does not transcribe again.
    expect(transcriber.calls).toBe(2);
    const again = await svc.syncSource("s1", { full: true });
    expect(again.media).toEqual({ queued: 0, expanded: 0, unchanged: 3 });
    expect(transcriber.calls).toBe(2);
  });

  it("queues media for the heavy job and ingests it there", async () => {
    const { store, svc, queued } = await setup(true);
    const report = await svc.syncSource("s1");
    expect(report.media).toEqual({ queued: 3, expanded: 0, unchanged: 0 });
    expect((await store.listArtifacts("p1")).filter((a) => ["image", "audio", "video"].includes(a.kind))).toHaveLength(0);
    for (const q of queued) await svc.ingestMedia(q.sourceId, q.doc);
    expect((await store.listArtifacts("p1")).filter((a) => ["image", "audio", "video"].includes(a.kind))).toHaveLength(3);
    // A job queued twice for the same file does nothing the second time.
    const twice = await svc.ingestMedia(queued[1]!.sourceId, queued[1]!.doc);
    expect(twice.media).toEqual({ queued: 0, expanded: 0, unchanged: 1 });
  });

});

/** A sync service whose media goes through a real job runner, as in `kg serve`. */
async function withJobs(transcriber: Transcriber, mediaRetry: Partial<MediaRetryPolicy>) {
  const { dataDir, folder } = await fixture();
  const store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o1", name: "Org", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o1", name: "Orders", createdAt: now() });
  await store.upsertSource({ id: "s1", kind: "folder", name: "Recordings", root: { path: folder }, schedule: "manual", projectId: "p1", createdAt: now() });
  const media = new MediaExpander({ processor: new SidecarMedia(), transcriber, vision: new SidecarVision(), dataDir, workDir: join(dataDir, "media-work"), readFrom: "original" });
  const jobs = new JobRunner(store);
  const svc = new SyncService({
    store, embedder: new HashingEmbedder(64), packs: packsFrom([]), converters: [new NativeConverter()], mirrorsDir: join(dataDir, "mirrors"),
    secrets: { revealSecret: async () => "", updateSecret: async () => {} }, media, mediaRetry,
    deferMedia: async (projectId, payload) => void (await jobs.enqueue(projectId, "media", payload, PRIORITY.backfill)),
  });
  jobs.on("media", async (job, signal) => void (await svc.ingestMedia(job.payload["sourceId"] as string, job.payload["doc"] as CanonicalDocument, signal)));
  const mediaJobs = async () => (await store.listJobs("p1")).filter((j) => j.kind === "media");
  const audioJob = async () => (await mediaJobs()).find((j) => (j.payload["doc"] as CanonicalDocument).externalId === "design-review.m4a")!;
  const kinds = async () => (await store.listArtifacts("p1")).map((a) => a.kind).filter((k) => ["image", "audio", "video"].includes(k)).sort();
  return { store, svc, jobs, folder, mediaJobs, audioJob, kinds };
}

describe("media retry (D-082)", () => {
  it("queues a failed media job again on a normal sync, and the file is read", async () => {
    const t = await withJobs(new FlakyTranscriber("design-review", 1), { backoffMs: 0 });
    expect((await t.svc.syncSource("s1")).media).toEqual({ queued: 3, expanded: 0, unchanged: 0 });
    await t.jobs.drain();
    expect(await t.kinds()).toEqual(["image", "video"]);
    expect(await t.audioJob()).toMatchObject({ state: "failed", attempts: 1, error: "worker unavailable" });

    // The folder cursor already holds the recording's hash, so only the retry brings it back.
    const second = await t.svc.syncSource("s1");
    expect(second.documents).toBe(0);
    expect(second.media).toEqual({ queued: 0, expanded: 0, unchanged: 0, retried: 1 });
    expect(await t.audioJob()).toMatchObject({ state: "queued", attempts: 1, payload: { lastError: "worker unavailable" } });
    expect(await t.mediaJobs()).toHaveLength(3);
    await t.jobs.drain();
    expect(await t.kinds()).toEqual(["audio", "image", "video"]);
    expect(await t.audioJob()).toMatchObject({ state: "done", attempts: 2 });

    // Nothing left to retry.
    expect((await t.svc.syncSource("s1")).media).toBeUndefined();
  });

  it("gives up after the attempt limit, and a full sync starts a fresh job", async () => {
    const transcriber = new FlakyTranscriber("design-review", 10);
    const t = await withJobs(transcriber, { backoffMs: 0, maxAttempts: 2 });
    await t.svc.syncSource("s1");
    await t.jobs.drain();
    expect((await t.svc.syncSource("s1")).media?.retried).toBe(1);
    await t.jobs.drain();
    expect(await t.audioJob()).toMatchObject({ state: "failed", attempts: 2 });
    expect((await t.svc.syncSource("s1")).media).toBeUndefined();

    transcriber.failures = 0;
    const full = await t.svc.syncSource("s1", { full: true });
    expect(full.media).toEqual({ queued: 1, expanded: 0, unchanged: 2 });
    await t.jobs.drain();
    expect(await t.kinds()).toEqual(["audio", "image", "video"]);
    // The old job stays failed; the newest job for the file is the one that counts.
    const audio = (await t.mediaJobs()).filter((j) => (j.payload["doc"] as CanonicalDocument).externalId === "design-review.m4a");
    expect(audio.map((j) => j.state).sort()).toEqual(["done", "failed"]);
    expect((await t.svc.syncSource("s1")).media).toBeUndefined();
  });

  it("waits out the backoff before trying again", async () => {
    const t = await withJobs(new FlakyTranscriber("design-review", 1), { backoffMs: 60 * 60_000 });
    await t.svc.syncSource("s1");
    await t.jobs.drain();
    expect((await t.svc.syncSource("s1")).media).toBeUndefined();
    expect((await t.audioJob()).state).toBe("failed");
    // An hour later it is due.
    const job = await t.audioJob();
    await t.store.enqueueJob({ ...job, finishedAt: new Date(Date.now() - 61 * 60_000).toISOString() });
    expect((await t.svc.syncSource("s1")).media?.retried).toBe(1);
  });

  it("retries a job cut off by a shutdown at once, without using up an attempt", async () => {
    const t = await withJobs(new FlakyTranscriber("design-review", 0), { backoffMs: 60 * 60_000, maxAttempts: 1 });
    await t.svc.syncSource("s1");
    const job = await t.audioJob();
    await t.store.enqueueJob({ ...job, state: "cancelled", attempts: 1, finishedAt: now(), error: "media cancelled" });
    expect((await t.svc.syncSource("s1")).media?.retried).toBe(1);
    expect(await t.audioJob()).toMatchObject({ state: "queued", attempts: 0 });
    await t.jobs.drain();
    expect(await t.kinds()).toEqual(["audio", "image", "video"]);
  });

  it("leaves a failed job alone when its file is gone or already read", async () => {
    const t = await withJobs(new FlakyTranscriber("design-review", 1), { backoffMs: 0 });
    await t.svc.syncSource("s1");
    await t.jobs.drain();
    const failed = await t.audioJob();
    // Read by another route since (here: straight through the media job handler).
    await t.svc.ingestMedia("s1", failed.payload["doc"] as CanonicalDocument);
    expect((await t.svc.syncSource("s1")).media).toBeUndefined();
    expect((await t.audioJob()).state).toBe("failed");

    const gone = await withJobs(new FlakyTranscriber("design-review", 1), { backoffMs: 0 });
    await gone.svc.syncSource("s1");
    await gone.jobs.drain();
    await rm(join(gone.folder, "design-review.m4a"));
    expect((await gone.svc.syncSource("s1")).media).toBeUndefined();
    expect((await gone.audioJob()).state).toBe("failed");
  });
});
