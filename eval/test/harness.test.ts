import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeModelSuite } from "@kg/inference";
import { MemoryStore } from "@kg/store";
import { driftRoundTrip, evaluate, evaluateDecisionChains, evaluateDrift, freshnessViolation, loadCorpus, ndcgAt, recallAt, reciprocalRank, snapshotRoundTrip } from "../src/index.js";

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
  it("ranks the current decision first on at least 90% of 30 chains and never shows a superseded one as current", async () => {
    const r = await evaluateDecisionChains(new MemoryStore(), fakeModelSuite(256));
    expect(r.chains).toBe(30);
    expect(r.currentFirst).toBeGreaterThanOrEqual(0.9);
    expect(r.askCurrentFirst).toBeGreaterThanOrEqual(0.9);
    expect(r.asOfFirst).toBeGreaterThanOrEqual(0.9);
    expect(r.supersededAsCurrent).toBe(0);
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
