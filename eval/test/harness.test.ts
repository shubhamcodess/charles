import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeModelSuite } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { PROSE_CHAINS, driftRoundTrip, evaluate, evaluateDecisionChains, evaluateDrift, evaluateMedia, freshnessViolation, loadCorpus, ndcgAt, recallAt, reciprocalRank, seedDecisionChains, snapshotRoundTrip } from "../src/index.js";

describe("metrics", () => {
  const rel = { a: 2, b: 1 };
  it("scores a perfect ranking as 1 and an empty one as 0", () => {
    expect(ndcgAt(["a", "b", "x"], rel, 10)).toBeCloseTo(1, 6);
    expect(ndcgAt(["x", "y"], rel, 10)).toBe(0);
    expect(recallAt(["x", "b"], rel, 20)).toBe(0.5);
    expect(reciprocalRank(["x", "b", "a"], rel)).toBeCloseTo(1 / 3, 6);
  });
  it("flags a stale item ranked above every current answer", () => {
    expect(freshnessViolation(["old", "a"], rel, ["old"])).toBe(true);
    expect(freshnessViolation(["a", "old"], rel, ["old"])).toBe(false);
  });
});

describe("synthetic estate (Phase 1 exit test with fake models)", () => {
  it("beats full-text-only and vector-only on nDCG@10 and recall@20, and keeps stale copies down", async () => {
    const { estate, golden } = await loadCorpus(resolve(import.meta.dirname, "../corpora/synthetic"));
    const m = fakeModelSuite(256);
    const r = await evaluate(new MemoryStore(), m, estate, golden);
    const by = Object.fromEntries(r.systems.map((s) => [s.system, s]));
    for (const base of ["bm25-only", "vector-only"]) {
      expect(by.full!.ndcg10).toBeGreaterThan(by[base]!.ndcg10);
      expect(by.full!.recall20).toBeGreaterThanOrEqual(by[base]!.recall20);
    }
    expect(by.full!.freshnessViolations).toBeLessThan(by["bm25-only"]!.freshnessViolations);
    expect(r.ask.okRate).toBeGreaterThan(0.8);
  });
});

describe("decision chains (Phase 2 exit test with fake models)", () => {
  it("gives an agent every version of 30 template chains and 10 prose histories in decision order, and what held on a past date", async () => {
    const r = await evaluateDecisionChains(new MemoryStore(), fakeModelSuite(256));
    expect(r.template.chains).toBe(30);
    expect(r.prose.chains).toBe(10);
    for (const part of [r.template, r.prose]) {
      expect(part.complete).toBeGreaterThanOrEqual(0.9);
      expect(part.inOrder).toBe(1);
      expect(part.asOfLast).toBeGreaterThanOrEqual(0.9);
      expect(part.wordingFalse).toBe(0);
    }
  });

  it("keeps an edited page's older text in the timeline, dated, and hides it after the date asked about", async () => {
    const seed = seedDecisionChains(0, PROSE_CHAINS.filter((p) => p.id === "prose-ledger-export"));
    const r = await evaluateDecisionChains(new MemoryStore(), fakeModelSuite(256), { seed });
    expect(r.prose).toMatchObject({ chains: 1, complete: 1, inOrder: 1, asOfLast: 1 });
  });
});

describe("planted stale facts and snapshots (Phase 3 exit test with fake models)", () => {
  it("finds at least 80% of planted stale facts with under 10% false alarms, and the code check keeps stale pages down", async () => {
    const { report } = await evaluateDrift(new MemoryStore(), fakeModelSuite(128));
    expect(report.detection).toBeGreaterThanOrEqual(0.8);
    expect(report.falseAlarmRate).toBeLessThan(0.1);
    expect(report.staleAboveFresh.with).toBeLessThan(report.staleAboveFresh.without);
  });

  it("scores the same on an imported snapshot", async () => {
    const m = fakeModelSuite(128);
    const { estate, golden } = await loadCorpus(resolve(import.meta.dirname, "../corpora/synthetic"));
    const r = await snapshotRoundTrip(m, estate, golden);
    expect(r.same).toBe(true);
    const d = await driftRoundTrip(m);
    expect(d.after.detection).toBe(d.before.detection);
    expect(d.after.falseAlarms).toBe(d.before.falseAlarms);
  });
});

describe("diagrams, pictures and meetings (Phase 4 exit check with fake models)", () => {
  it("reads every medium and cites meetings at the moment the answer was said", async () => {
    const r = await evaluateMedia(new MemoryStore(), fakeModelSuite(256), { services: 8 });
    const g = Object.fromEntries(r.groups.map((x) => [x.group, x]));
    // Diagrams and pictures: parsed or described, then found like pages.
    expect(g["diagram"]!.gap).toBeLessThanOrEqual(0.1);
    expect(g["image"]!.gap).toBeLessThanOrEqual(0.1);
    // Meetings: the right recording is in the top five and its hit covers the answer's second.
    // How high it ranks against pages depends on the real reranker, so the 10-point check waits for the Mac.
    expect(g["meeting"]!.recall5).toBe(1);
    expect(r.momentHits).toBe(r.meetingQuestions);
    expect(r.timedCitations).toBe(r.meetingQuestions);
    expect(r.segments.image).toBe(8);
    expect(r.segments.transcript).toBeGreaterThanOrEqual(8 * 3);
  }, 30_000);
});
