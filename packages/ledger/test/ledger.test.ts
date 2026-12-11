import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { now, type Source } from "@kg/core";
import { fakeModelSuite, NativeConverter, SubtitleTranscriber } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { StaticCodeGraph, codeSymbol, syncCodeRefs } from "@kg/linking";
import type { CanonicalDocument } from "@kg/connectors";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";
import { Ranker } from "@kg/ranking";
import { Channel, Ledger, history } from "../src/index.js";

const DAY = 86_400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
const m = fakeModelSuite(128);

let store: MemoryStore;
let ledger: Ledger;
let ingestor: Ingestor;
let wiki: Source;
let notes: Source;
let git: Source;

const doc = (id: string, kind: CanonicalDocument["kind"], title: string, text: string, daysAgo: number, extra: Partial<CanonicalDocument> = {}): CanonicalDocument => ({
  externalId: `${kind}:${id}`, kind, title, authors: ["ana"], createdAt: ago(daysAgo), updatedAt: ago(daysAgo), blocks: [{ headingPath: [title], text }], ...extra,
});

async function add(source: Source, d: CanonicalDocument) {
  const run = await IngestRun.open(store, "p1");
  const r = await ingestor.ingest(run, source, d);
  await embedPending(store, m.embedder, "p1");
  return ledger.scanSegments("p1", r.added);
}

beforeEach(async () => {
  store = new MemoryStore();
  await store.init();
  await store.upsertOrganization({ id: "o", name: "o", createdAt: now() });
  await store.upsertProject({ id: "p1", organizationId: "o", name: "Shop", createdAt: now() });
  wiki = { id: "wiki", projectId: "p1", kind: "confluence", name: "wiki", route: "rest-token", root: {}, schedule: "manual", createdAt: now() };
  notes = { ...wiki, id: "notes", kind: "folder", name: "notes", route: "local" };
  git = { ...wiki, id: "git", kind: "git", name: "shop", route: "local" };
  for (const s of [wiki, notes, git]) await store.upsertSource(s);
  await syncCodeRefs(store, "p1", new StaticCodeGraph([
    codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.OrderService", name: "OrderService", path: "src/OrderService.java", commit: "c1" }),
    codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.InventoryClient", name: "InventoryClient", path: "src/InventoryClient.java", commit: "c1" }),
    codeSymbol({ repo: "shop", kind: "class", fqn: "com.shop.OrderMailer", name: "OrderMailer", path: "src/OrderMailer.java", commit: "c1" }),
  ]));
  ingestor = new Ingestor(store);
  ledger = new Ledger(store, m, { hints: [/^decision\s*:/i] });
});

describe("building the ledger", () => {
  it("extracts a decision, resolves its scope in the lexicon and links its evidence", async () => {
    const r = await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events from OrderService to InventoryClient over Kafka because HTTP calls failed under load.", 300));
    expect(r.decisions).toHaveLength(1);
    const d = r.decisions[0]!;
    expect(d.status).toBe("accepted");
    expect(d.scope).toEqual(expect.arrayContaining(["OrderService", "InventoryClient"]));
    expect(d.rationale).toMatch(/HTTP calls failed/);
    expect(d.decidedAt).toBe(ago(300).slice(0, 10) + d.decidedAt.slice(10));
    const affects = await store.linksFrom([d.id], ["AFFECTS"]);
    expect(affects.length).toBe(2);
    expect((await store.linksFrom([d.id], ["EVIDENCED_BY"]))[0]!.to).toBe(d.evidence[0]);
    // Plain text with no decision language is not a candidate.
    const none = await add(wiki, doc("faq", "page", "FAQ", "The office wifi password is printed at reception for visitors.", 10));
    expect(none.candidates).toBe(0);
  });

  it("supersedes an older decision on the same scope, never deletes it, and ranks the current one first", async () => {
    const first = (await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events from OrderService to InventoryClient over Kafka.", 300))).decisions[0]!;
    const second = await add(wiki, doc("adr2", "adr", "ADR-2 Order events", "We decided that OrderService no longer publishes order events to InventoryClient over Kafka; from now on it calls InventoryClient over HTTP.", 20));
    expect(second.superseded).toBe(1);
    const old = (await store.getDecision(first.id))!;
    expect(old.status).toBe("superseded");
    expect(old.supersededBy).toBe(second.decisions[0]!.id);
    expect(old.validTo).toBe(second.decisions[0]!.decidedAt);
    // Its evidence is demoted in retrieval.
    const [seg] = await store.getSegments(old.evidence);
    expect(seg!.priors?.refersToSuperseded).toBe(true);

    const found = await ledger.find("p1", { query: "How does OrderService send order events to InventoryClient?" });
    expect(found[0]!.decision.id).toBe(second.decisions[0]!.id);
    expect(found.every((v) => v.decision.status === "accepted")).toBe(true);
    expect(found[0]!.chain.map((c) => c.id)).toEqual([first.id, second.decisions[0]!.id]);
    // As of a year ago, the first decision was the one in force.
    const then = await ledger.find("p1", { query: "order events", asOf: ago(200) });
    expect(then.map((v) => v.decision.id)).toEqual([first.id]);
  });

  it("asks instead of applying when the newer source has lower authority", async () => {
    await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events from OrderService to InventoryClient over Kafka.", 300));
    const chat = await add(notes, doc("standup", "message", "Standup notes", "We agreed OrderService no longer publishes order events to InventoryClient over Kafka.", 5));
    expect(chat.superseded).toBe(0);
    expect(chat.pending).toBe(1);
    const channel = new Channel({ store, ledger, workDir: await mkdtemp(join(tmpdir(), "kg-ch-")) });
    const q = (await channel.questions("p1")).find((x) => x.kind === "supersession")!;
    expect(q.text).toMatch(/Does the later one replace the earlier one/);
    const res = await channel.answer("p1", q.id, "raj", "yes, Kafka was dropped in March");
    expect(res.outcome).toBe("superseded");
    expect((await channel.questions("p1")).some((x) => x.id === q.id)).toBe(false);
    const [adr] = await store.listDecisions("p1", { status: ["superseded"] });
    expect(adr!.statement).toMatch(/over Kafka/);
  });

  it("marks a reverted decision and restores the one it had replaced", async () => {
    const a = (await add(git, doc("c1", "commit", "Mail confirmations from OrderMailer", "Mail confirmations from OrderMailer\n\nFrom now on OrderMailer sends confirmation emails directly after payment.", 200))).decisions[0]!;
    const b = (await add(git, doc("c2", "commit", "Move confirmations to the outbox", "Move confirmations to the outbox\n\nFrom now on OrderMailer no longer sends confirmation emails directly after payment; they go through the outbox instead.", 50))).decisions[0]!;
    expect((await store.getDecision(a.id))!.status).toBe("superseded");
    const r = await add(git, doc("c3", "commit", 'Revert "Move confirmations to the outbox"', 'Revert "Move confirmations to the outbox"\n\nThis reverts commit c2.', 10));
    expect(r.reverted).toEqual([b.id]);
    expect((await store.getDecision(b.id))!.status).toBe("reverted");
    const restored = (await store.getDecision(a.id))!;
    expect(restored.status).toBe("accepted");
    expect(restored.supersededBy).toBeUndefined();
  });
});

describe("interview channel", () => {
  it("keeps every entry with its author, ingests attachments, links known pages, transcribes recordings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kg-ch-"));
    await add(wiki, doc("p9", "page", "Inventory design", "InventoryClient reserves stock for fifteen minutes.", 30, { url: "https://wiki.example.com/pages/9" }));
    await writeFile(join(dir, "retro.md"), "# Retro\n\nReservation timeouts caused most support tickets in November.\n");
    await writeFile(join(dir, "call.m4a"), "");
    await writeFile(join(dir, "call.vtt"), "WEBVTT\n\n00:00:02.000 --> 00:00:06.000\n<v Raj>We agreed InventoryClient holds stock for ten minutes from now on.\n");
    const channel = new Channel({ store, ledger, embedder: m.embedder, transcriber: new SubtitleTranscriber(), converters: [new NativeConverter()], workDir: dir });

    const note = await channel.post("p1", { author: "raj", text: "See the retro and the design page.", attachments: [join(dir, "retro.md")], links: ["https://wiki.example.com/pages/9/"] });
    expect(note.attachments).toHaveLength(1);
    expect(note.linked).toHaveLength(1);
    const art = (await store.getArtifact(note.artifactId))!;
    expect(art.authors).toEqual(["raj"]);
    expect((await store.linksFrom([note.artifactId], ["LINKS_TO"])).map((l) => l.to)).toEqual(expect.arrayContaining([...note.attachments, ...note.linked]));

    const rec = await channel.post("p1", { author: "raj", audio: join(dir, "call.m4a") });
    const [seg] = await store.listSegmentsByArtifact(rec.artifactId, false);
    expect(seg!.text).toMatch(/Raj: We agreed InventoryClient holds stock for ten minutes/);
    expect(seg!.locator.timeStart).toBe(2);
    // The recording's decision language makes it a candidate for the ledger like any other text.
    const scanned = await ledger.scanSegments("p1", [seg!.id]);
    expect(scanned.decisions[0]!.scope).toContain("InventoryClient");

    const dec = await channel.post("p1", { author: "mia", text: "Stock holds are released by the sweeper every minute.", decision: true, scope: ["InventoryClient"] });
    expect(dec.decision!.author).toBe("mia");
    expect(dec.decision!.status).toBe("accepted");
    expect(dec.decision!.evidence).toEqual(dec.segmentIds);
    await expect(channel.post("p1", { author: "", text: "x" })).rejects.toThrow(/author/);
  });

  it("asks about proposed decisions and gaps, and turns confirmed answers into decisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kg-ch-"));
    const channel = new Channel({ store, ledger, embedder: m.embedder, workDir: dir, gapMinArtifacts: 2 });
    await add(wiki, doc("rfc", "page", "RFC: retries", "Proposed: we decided OrderService retries InventoryClient calls three times (draft, under discussion).", 40));
    await add(wiki, doc("a", "page", "Order flow", "OrderMailer sends the confirmation email.", 30));
    await add(wiki, doc("b", "page", "Support FAQ", "Missing confirmation emails are resent by OrderMailer.", 20));

    const qs = await channel.questions("p1");
    const confirm = qs.find((q) => q.kind === "confirm-decision")!;
    expect(confirm.text).toMatch(/RFC: retries .* Is this still in force\?/);
    await expect(channel.answer("p1", confirm.id, "raj", "maybe")).rejects.toThrow(/yes, no or skip/);
    const ok = await channel.answer("p1", confirm.id, "raj", "Yes");
    expect(ok.decision!.status).toBe("accepted");
    expect(ok.decision!.deciders).toContain("raj");

    const gap = (await channel.questions("p1")).find((q) => q.kind === "gap")!;
    expect(gap.text).toMatch(/OrderMailer comes up in 2/);
    const rec = await channel.answer("p1", gap.id, "mia", "OrderMailer only sends mail after the order transaction commits, so customers never get mail for a failed order.");
    expect(rec.decision!.author).toBe("mia");
    expect(rec.decision!.scope).toContain("OrderMailer");
    expect((await channel.questions("p1")).some((q) => q.id === gap.id)).toBe(false);
    // The answer itself is a channel entry with its author.
    const src = await channel.source("p1");
    expect((await store.findArtifact("p1", src.id, `answer:${gap.id}`))!.authors).toEqual(["mia"]);
  });
});

describe("history and retrieval", () => {
  it("builds a dated timeline for code and lets current decisions reach ask_context", async () => {
    await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events from OrderService to InventoryClient over Kafka.", 300));
    await add(wiki, doc("adr2", "adr", "ADR-2 Order events", "We decided that OrderService no longer publishes order events over Kafka; from now on it calls InventoryClient over HTTP.", 20));
    await add(git, doc("c9", "commit", "Call inventory over HTTP from OrderService", "Call inventory over HTTP from OrderService", 18));
    const ranker = new Ranker({ store, ...m });
    const t = await history(store, ranker, "p1", { name: "OrderService" });
    expect(t.entries.map((e) => e.at)).toEqual([...t.entries.map((e) => e.at)].sort());
    expect(t.entries.filter((e) => e.type === "decision").map((e) => e.status)).toEqual(["superseded", "accepted"]);
    expect(t.entries.some((e) => e.kind === "commit")).toBe(true);

    const pack = await ranker.ask("p1", { question: "How does OrderService talk to InventoryClient?" });
    expect(pack.items[0]!.title).toBe("ADR-2 Order events");
    expect(pack.items.find((i) => i.title === "ADR-1 Order events")?.score ?? 0).toBeLessThan(pack.items[0]!.score);
  });
});

describe("order and code changes", () => {
  it("keeps a chain in decision order when pages arrive out of order, and a revert restores only the step before", async () => {
    const v3 = await add(git, doc("c3", "commit", "OrderMailer: switch to Postmark", "We decided to switch OrderMailer from Mailgun to Postmark for order emails.", 10, { commit: "c3" }));
    // A commit may replace a design page: it changed the code.
    const v1 = await add(wiki, doc("p1", "page", "OrderMailer mail provider", "We decided to switch OrderMailer from SES to Mailgun for order emails.", 100));
    const v0 = await add(wiki, doc("p0", "page", "OrderMailer design", "We decided that OrderMailer sends order emails through SES.", 200));
    const [d0, d1, d3] = [v0.decisions[0]!, v1.decisions[0]!, v3.decisions[0]!];
    const after = async (id: string) => (await store.getDecision(id))!;
    expect((await after(d0.id)).supersededBy).toBe(d1.id);
    expect((await after(d0.id)).validTo).toBe(d1.decidedAt);
    expect((await after(d1.id)).supersededBy).toBe(d3.id);
    expect((await after(d3.id)).status).toBe("accepted");
    expect((await ledger.chain(d3.id)).map((c) => c.id)).toEqual([d0.id, d1.id, d3.id]);
    const then = await ledger.find("p1", { query: "order email provider", asOf: ago(50) });
    expect(then[0]!.decision.id).toBe(d1.id);

    // The revert's message quotes the change; it is not read as a new decision.
    const rv = await add(git, doc("c4", "commit", 'Revert "OrderMailer: switch to Postmark"', 'Revert "OrderMailer: switch to Postmark". We decided to switch OrderMailer from Mailgun to Postmark.', 2, { commit: "c4" }));
    expect(rv.decisions).toHaveLength(0);
    expect(rv.reverted).toEqual([d3.id]);
    expect((await after(d1.id)).status).toBe("accepted");
    expect((await after(d0.id)).status).toBe("superseded");
    const now1 = await ledger.find("p1", { query: "order email provider" });
    expect(now1.filter((v) => v.current).map((v) => v.decision.id)).toEqual([d1.id]);
  });
});

describe("decisions said out loud", () => {
  it("finds a decision in a meeting recording with the spoken cues, and never in screen text", async () => {
    const { loadPacks } = await import("@kg/connectors");
    const { findCandidates } = await import("../src/extract.js");
    const packs = await loadPacks(join(__dirname, "..", "..", "..", "packs"));
    const rec: Source = { ...wiki, id: "rec", kind: "folder", name: "recordings", route: "local" };
    await store.upsertSource(rec);
    const run = await IngestRun.open(store, "p1");
    const r = await ingestor.ingest(run, rec, {
      externalId: "design-review.m4a", kind: "audio", title: "Design review", authors: [], updatedAt: ago(3),
      blocks: [
        { headingPath: ["Transcript", "0:00-0:40"], modality: "transcript", standalone: true, locator: { timeStart: 0, timeEnd: 40 }, text: "Asha: The payment retries are timing out under load and the queue keeps growing." },
        { headingPath: ["Transcript", "0:40-1:30"], modality: "transcript", standalone: true, locator: { timeStart: 40, timeEnd: 90 }, text: "Ravi: Okay, let's go with Kafka for payment retries, it gives us replay." },
        { headingPath: ["Screen", "1:35"], modality: "frame", standalone: true, locator: { timeStart: 95 }, text: "Slide: let's go with Kafka for payment retries and replay" },
      ],
    });
    const segs = await store.getSegments(r.added);
    const found = await findCandidates(segs, m.decisions, packs.decisionHints());
    expect(found.map((c) => [c.segment.modality, c.segment.locator.timeStart, c.hinted])).toEqual([["transcript", 40, true]]);
  });
});
