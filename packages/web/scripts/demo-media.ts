// A recording and a picture for the demo, so a recording citation plays from its second and a
// picture citation shows its region. The files are made here (a tone track and a flat diagram),
// and their transcript and region text are written as a media step would leave them.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { Source } from "@kg/core";
import type { Embedder } from "@kg/inference";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";
import type { KnowledgeStore } from "@kg/store";

/** Mono 16-bit PCM: a quiet hum, with a soft chime where each moment starts so a seek is audible. */
export function toneWav(seconds: number, chimes: number[], rate = 8000): Buffer {
  const n = seconds * rate;
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    let v = 0.04 * Math.sin(2 * Math.PI * 196 * t) + 0.02 * Math.sin(2 * Math.PI * 294 * t);
    for (const c of chimes) {
      const d = t - c;
      if (d >= 0 && d < 0.6) v += 0.25 * Math.exp(-d * 7) * Math.sin(2 * Math.PI * 880 * d);
    }
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

type Rgb = [number, number, number];
type Rect = { x: number; y: number; w: number; h: number; fill: Rgb; line: Rgb };

/** A flat PNG: background, filled boxes with borders, and straight connectors. */
function diagramPng(width: number, height: number, rects: Rect[], links: Array<[number, number, number, number]>): Buffer {
  const px = Buffer.alloc(width * height * 3);
  const set = (x: number, y: number, c: Rgb) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const o = (y * width + x) * 3;
    px[o] = c[0];
    px[o + 1] = c[1];
    px[o + 2] = c[2];
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) set(x, y, (x + y) % 24 === 0 ? [236, 236, 232] : [246, 246, 243]);
  const line: Rgb = [120, 120, 116];
  for (const [x1, y1, x2, y2] of links) {
    const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
    for (let s = 0; s <= steps; s++) {
      const x = Math.round(x1 + ((x2 - x1) * s) / steps);
      const y = Math.round(y1 + ((y2 - y1) * s) / steps);
      for (let d = -1; d <= 1; d++) set(x, y + d, line), set(x + d, y, line);
    }
  }
  for (const r of rects) {
    for (let y = r.y; y < r.y + r.h; y++)
      for (let x = r.x; x < r.x + r.w; x++) {
        const edge = x < r.x + 3 || y < r.y + 3 || x >= r.x + r.w - 3 || y >= r.y + r.h - 3;
        set(x, y, edge ? r.line : r.fill);
      }
    // A few "text" bars, so a box reads as labelled at a glance.
    for (let k = 0; k < 3; k++) for (let y = r.y + 24 + k * 22; y < r.y + 34 + k * 22 && y < r.y + r.h - 10; y++) for (let x = r.x + 18; x < r.x + r.w - 18 - k * 30; x++) set(x, y, r.line);
  }
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) px.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, "ascii"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(tb) >>> 0);
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const TURNS: Array<[number, number, string]> = [
  [0, 15, "Asha: Let's start with order notifications. The open question is how events leave the order service."],
  [15, 32, "Ravi: We agreed the order service writes each event to an outbox table in the same transaction as the order, and a relay publishes them to Kafka."],
  [32, 48, "Meera: After a broker outage the relay replays from the outbox, so no event is lost while Kafka is down; consumers must ignore duplicates."],
  [48, 62, "Tom: Payment capture stays asynchronous and starts only after stock reservation succeeds."],
  [62, 75, "Asha: Action for Ravi: add the relay's retry policy to the order notifications page by Friday."],
];

const BOXES: Array<{ name: string; text: string; r: Rect }> = [
  { name: "Order service", text: "Order service: places the order and writes its events to the outbox in the same transaction.", r: { x: 50, y: 210, w: 210, h: 120, fill: [226, 236, 250], line: [90, 120, 170] } },
  { name: "Outbox table", text: "Outbox table: holds each event until the relay has published it.", r: { x: 340, y: 210, w: 200, h: 120, fill: [236, 244, 230], line: [100, 140, 90] } },
  { name: "Outbox relay", text: "Outbox relay: reads new rows from the outbox and publishes them to Kafka, retrying until the broker accepts them.", r: { x: 620, y: 70, w: 230, h: 110, fill: [250, 238, 222], line: [180, 130, 70] } },
  { name: "Kafka", text: "Kafka topic order-events: consumers such as notifications and analytics read from here and must ignore duplicates.", r: { x: 620, y: 360, w: 290, h: 120, fill: [240, 232, 248], line: [130, 100, 170] } },
];

export async function seedDemoMedia(store: KnowledgeStore, embedder: Embedder, dataDir: string, source: Source): Promise<void> {
  await mkdir(join(dataDir, "blobs"), { recursive: true });
  await writeFile(join(dataDir, "blobs", "architecture-review.wav"), toneWav(75, TURNS.map((t) => t[0])));
  await writeFile(join(dataDir, "blobs", "order-flow.png"), diagramPng(960, 540, BOXES.map((b) => b.r), [[260, 270, 340, 270], [540, 260, 620, 125], [735, 180, 735, 360]]));
  const at = new Date(Date.now() - 13 * 86_400_000).toISOString();
  const ingestor = new Ingestor(store);
  const run = await IngestRun.open(store, source.projectId);
  await ingestor.ingest(run, source, {
    externalId: "audio:architecture-review", kind: "audio", title: "Architecture review, Dec 2", authors: ["asha"], createdAt: at, updatedAt: at,
    blob: "blobs/architecture-review.wav",
    blocks: TURNS.map(([start, end, text]) => ({ headingPath: ["Architecture review, Dec 2", "Transcript"], text, modality: "transcript" as const, locator: { timeStart: start, timeEnd: end }, standalone: true })),
  });
  await ingestor.ingest(run, source, {
    externalId: "image:order-flow", kind: "image", title: "Order flow diagram", authors: ["ravi"], createdAt: at, updatedAt: at,
    blob: "blobs/order-flow.png",
    blocks: [
      { headingPath: ["Order flow diagram"], text: "A diagram of how an order's events reach Kafka: the order service, the outbox table, the outbox relay and the order-events topic.", modality: "image" as const, standalone: true },
      ...BOXES.map((b) => ({ headingPath: ["Order flow diagram", b.name], text: b.text, modality: "image" as const, locator: { box: [b.r.x, b.r.y, b.r.w, b.r.h] as [number, number, number, number] }, standalone: true })),
    ],
  });
  // A page that was edited after it was first written, so the reader has an earlier version to show.
  const first = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const page = (at: string, retry: string) => ({
    externalId: "page:relay-retry", kind: "page" as const, title: "Outbox relay retry policy", authors: ["ravi"], createdAt: first, updatedAt: at,
    blocks: [
      { headingPath: ["Outbox relay retry policy"], text: "The outbox relay publishes each new outbox row to the order-events topic in the order it was written.", standalone: true },
      { headingPath: ["Outbox relay retry policy", "Retries"], text: retry, standalone: true },
    ],
  });
  await ingestor.ingest(run, source, page(first, "When Kafka refuses a publish, the relay retries three times, one second apart, and then stops and pages the on-call engineer."));
  await ingestor.ingest(run, source, page(new Date(Date.now() - 6 * 86_400_000).toISOString(), "When Kafka refuses a publish, the relay keeps retrying with backoff from one second up to one minute, and pages the on-call engineer after ten minutes."));
  await embedPending(store, embedder, source.projectId);
}
