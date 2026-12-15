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
  return r;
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
  ledger = new Ledger(store, m.embedder, { hints: [/^decision\s*:/i, /\bwe (have )?(decided|agreed)\b/i] });
});

describe("recording decisions", () => {
  it("never extracts decisions from synced text", async () => {
    await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events from OrderService to InventoryClient over Kafka.", 300));
    expect(await store.listDecisions("p1", {})).toEqual([]);
  });

  it("records a decision, resolves its scope in the lexicon and links its evidence", async () => {
    const r = await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events over Kafka.", 300));
    const { decision: d } = await ledger.record("p1", { statement: "OrderService publishes order events to InventoryClient over Kafka.", author: "ana", rationale: "HTTP calls failed under load", evidence: r.added, decidedAt: ago(300) });
    expect(d.status).toBe("accepted");
    expect(d.origin).toBe("human");
    expect(d.scope).toEqual(expect.arrayContaining(["OrderService", "InventoryClient"]));
    expect((await store.linksFrom([d.id], ["AFFECTS"])).length).toBe(2);
    expect((await store.linksFrom([d.id], ["EVIDENCED_BY"]))[0]!.to).toBe(r.added[0]);
  });

  it("replaces only what the recorder names, keeps the chain in decision order and lets a revert restore the step before", async () => {
    const page = await add(wiki, doc("p0", "page", "OrderMailer design", "OrderMailer sends order emails through SES.", 200));
    const d3 = (await ledger.record("p1", { statement: "OrderMailer sends order emails through Postmark.", author: "raj", decidedAt: ago(10) })).decision;
    const d0 = (await ledger.record("p1", { statement: "OrderMailer sends order emails through SES.", author: "ana", decidedAt: ago(200), evidence: page.added })).decision;
    // Unrelated decision on the same scope: not named, so not replaced.
    const other = (await ledger.record("p1", { statement: "OrderMailer retries a failed send twice.", author: "ana", decidedAt: ago(150) })).decision;
    expect((await store.getDecision(d0.id))!.status).toBe("accepted");
    // Recorded out of order: the middle step arrives last and names both older and newer neighbours' predecessor.
    await ledger.supersede(d3.id, d0.id);
    const d1 = (await ledger.record("p1", { statement: "OrderMailer sends order emails through Mailgun.", author: "mia", decidedAt: ago(100), supersedes: [d0.id] })).decision;
    const after = async (id: string) => (await store.getDecision(id))!;
    expect((await after(d0.id)).supersededBy).toBe(d1.id);
    expect((await after(d0.id)).validTo).toBe(d1.decidedAt);
    expect((await after(d1.id)).supersededBy).toBe(d3.id);
    expect((await after(d3.id)).status).toBe("accepted");
    expect((await after(other.id)).status).toBe("accepted");
    // The replaced decision's evidence is demoted in retrieval.
    expect((await store.getSegments(page.added))[0]!.priors?.refersToSuperseded).toBe(true);

    await ledger.revert(d3.id);
    expect((await after(d3.id)).status).toBe("reverted");
    expect((await after(d1.id)).status).toBe("accepted");
    expect((await after(d0.id)).status).toBe("superseded");
    await expect(ledger.record("p1", { statement: "x replaces nothing real", author: "a", supersedes: ["dec_missing"] })).rejects.toThrow(/dec_missing/);
  });
});

describe("decisions timeline", () => {
  it("returns every version of what was written, oldest first, with dates and decision wording, and lets the agent judge", async () => {
    await add(wiki, doc("mail", "page", "OrderMailer provider", "We decided that OrderMailer sends order emails through SES.", 200));
    // The same page edited later: the old text stays, marked with when it was replaced.
    await add(wiki, doc("mail", "page", "OrderMailer provider", "We decided that OrderMailer sends order emails through Mailgun instead of SES.", 60));
    await add(git, doc("c9", "commit", "OrderMailer: switch to Postmark", "Switch OrderMailer to Postmark for order emails.", 10, { commit: "c9" }));
    await add(wiki, doc("faq", "page", "OrderMailer FAQ", "OrderMailer emails are logged for thirty days.", 30));
    const rec = await ledger.record("p1", { statement: "OrderMailer sends order emails through Postmark.", author: "raj", decidedAt: ago(9) });
    const ranker = new Ranker({ store, ...m });

    const t = await ledger.timeline(ranker, "p1", { query: "Which provider does OrderMailer send order emails through?" });
    expect(t.entries.map((e) => e.at)).toEqual([...t.entries.map((e) => e.at)].sort());
    const texts = t.entries.map((e) => e.text);
    const ses = t.entries.find((e) => e.text.includes("through SES."))!;
    const mailgun = t.entries.find((e) => e.text.includes("Mailgun"))!;
    expect(ses.replacedAt).toBe(mailgun.at);
    expect(mailgun.replacedAt).toBeUndefined();
    expect(ses.decisionWording && mailgun.decisionWording).toBe(true);
    expect(t.entries.find((e) => e.kind === "commit")!.decisionWording).toBe(false);
    expect(t.entries.find((e) => e.title === "OrderMailer FAQ")?.decisionWording ?? false).toBe(false);
    expect(texts.indexOf(ses.text)).toBeLessThan(texts.indexOf(mailgun.text));
    const recorded = t.entries.find((e) => e.type === "recorded")!;
    expect(recorded.id).toBe(rec.decision.id);
    expect(recorded.status).toBe("accepted");
    expect(t.entries.at(-1)!.id).toBe(rec.decision.id);

    // As things stood 100 days ago: only the SES text had been written.
    const then = await ledger.timeline(ranker, "p1", { query: "OrderMailer order emails provider", asOf: ago(100) });
    expect(then.entries.map((e) => e.text).some((x) => x.includes("Mailgun") || x.includes("Postmark"))).toBe(false);
    await expect(ledger.timeline(ranker, "p1", {})).rejects.toThrow(/query or a scope/);
  });

  it("flags what was said in a meeting with the spoken cues, never text on screen", async () => {
    const { loadPacks } = await import("@kg/connectors");
    const packs = await loadPacks(join(__dirname, "..", "..", "..", "packs"));
    const spoken = new Ledger(store, m.embedder, { hints: packs.decisionHints() });
    const rec: Source = { ...wiki, id: "rec", kind: "folder", name: "recordings", route: "local" };
    await store.upsertSource(rec);
    const run = await IngestRun.open(store, "p1");
    await ingestor.ingest(run, rec, {
      externalId: "design-review.m4a", kind: "audio", title: "Design review", authors: [], updatedAt: ago(3),
      blocks: [
        { headingPath: ["Transcript", "0:00-0:40"], modality: "transcript", standalone: true, locator: { timeStart: 0, timeEnd: 40 }, text: "Asha: The payment retries are timing out under load and the queue keeps growing." },
        { headingPath: ["Transcript", "0:40-1:30"], modality: "transcript", standalone: true, locator: { timeStart: 40, timeEnd: 90 }, text: "Ravi: Okay, let's go with Kafka for payment retries, it gives us replay." },
        { headingPath: ["Screen", "1:35"], modality: "frame", standalone: true, locator: { timeStart: 95 }, text: "Slide: let's go with Kafka for payment retries and replay" },
      ],
    });
    await embedPending(store, m.embedder, "p1");
    const t = await spoken.timeline(new Ranker({ store, ...m }), "p1", { query: "payment retries Kafka" });
    const segs = new Map((await store.getSegments(t.entries.map((e) => e.id))).map((x) => [x.id, x]));
    const flagged = t.entries.filter((e) => e.decisionWording).map((e) => [segs.get(e.id)!.modality, segs.get(e.id)!.locator.timeStart]);
    expect(flagged).toEqual([["transcript", 40]]);
  });
});

describe("interview channel", () => {
  it("keeps every entry with its author, ingests attachments, links known pages, transcribes recordings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kg-ch-"));
    await add(wiki, doc("p9", "page", "Inventory design", "InventoryClient reserves stock for fifteen minutes.", 30, { url: "https://wiki.example.com/pages/9" }));
    await writeFile(join(dir, "retro.md"), "# Retro\n\nReservation timeouts caused most support tickets in November.\n");
    await writeFile(join(dir, "call.m4a"), "");
    await writeFile(join(dir, "call.vtt"), "WEBVTT\n\n00:00:02.000 --> 00:00:06.000\n<v Raj>We agreed InventoryClient holds stock for ten minutes from now on.\n");
    const channel = new Channel({ store, ledger, embedder: m.embedder, transcriber: new SubtitleTranscriber(), converters: [new NativeConverter()], workDir: dir, dataDir: dir });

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

    const dec = await channel.post("p1", { author: "mia", text: "Stock holds are released by the sweeper every minute.", decision: true, scope: ["InventoryClient"] });
    expect(dec.decision!.author).toBe("mia");
    expect(dec.decision!.status).toBe("accepted");
    expect(dec.decision!.evidence).toEqual(dec.segmentIds);
    await expect(channel.post("p1", { author: "", text: "x" })).rejects.toThrow(/author/);

    // The conversation view: one entry per post, attachments under the post that brought them.
    const { entries, more } = await channel.entries("p1");
    expect(more).toBe(false);
    expect(entries).toHaveLength(3);
    const byId = new Map(entries.map((e) => [e.id, e]));
    const n = byId.get(note.artifactId)!;
    expect(n).toMatchObject({ kind: "note", author: "raj", text: "See the retro and the design page.", playable: false });
    expect(n.attachments).toEqual([expect.objectContaining({ id: note.attachments[0], fileName: "retro.md" })]);
    expect(n.links).toEqual([{ url: "https://wiki.example.com/pages/9/", artifactId: note.linked[0], title: "Inventory design" }]);
    const r = byId.get(rec.artifactId)!;
    expect(r).toMatchObject({ kind: "recording", text: "", playable: true });
    expect(r.moments).toEqual([expect.objectContaining({ segmentId: seg!.id, start: 2, end: 6 })]);
    expect((await store.getArtifact(rec.artifactId))!.blob).toMatch(/^blobs\/sha256\//);
    expect(byId.get(dec.artifactId)).toMatchObject({ kind: "decision", decision: { id: dec.decision!.id, status: "accepted", scope: ["InventoryClient"] } });
    const page = await channel.entries("p1", { limit: 2 });
    expect(page.entries).toHaveLength(2);
    expect(page.more).toBe(true);
    expect((await channel.entries("p1", { before: page.entries[1]!.at })).entries.every((e) => e.at < page.entries[1]!.at)).toBe(true);
  });

  it("asks about proposed decisions and gaps, and turns confirmed answers into decisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kg-ch-"));
    const channel = new Channel({ store, ledger, embedder: m.embedder, workDir: dir, gapMinArtifacts: 2 });
    const rfc = await add(wiki, doc("rfc", "page", "RFC: retries", "Proposed: OrderService retries InventoryClient calls three times (draft, under discussion).", 40));
    await ledger.record("p1", { statement: "OrderService retries InventoryClient calls three times.", author: "ana", status: "proposed", evidence: rfc.added });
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
    // In the conversation, the answer shows the question it answers and the decision it became.
    const shown = (await channel.entries("p1")).entries.find((e) => e.answers?.id === gap.id)!;
    expect(shown).toMatchObject({ kind: "answer", author: "mia", answers: { question: gap.text }, decision: { id: rec.decision!.id } });
    expect(shown.text).toMatch(/^OrderMailer only sends mail/);
  });
});

describe("history and retrieval", () => {
  it("builds a dated timeline for code and lets a replaced decision's evidence drop in ask_context", async () => {
    const a1 = await add(wiki, doc("adr1", "adr", "ADR-1 Order events", "We decided to publish order events from OrderService to InventoryClient over Kafka.", 300));
    const a2 = await add(wiki, doc("adr2", "adr", "ADR-2 Order events", "We decided that OrderService no longer publishes order events over Kafka; from now on it calls InventoryClient over HTTP.", 20));
    await add(git, doc("c9", "commit", "Call inventory over HTTP from OrderService", "Call inventory over HTTP from OrderService", 18));
    const first = await ledger.record("p1", { statement: "OrderService publishes order events to InventoryClient over Kafka.", author: "ana", decidedAt: ago(300), evidence: a1.added });
    await ledger.record("p1", { statement: "OrderService calls InventoryClient over HTTP.", author: "raj", decidedAt: ago(20), evidence: a2.added, supersedes: [first.decision.id] });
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
