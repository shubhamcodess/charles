import { describe, expect, it } from "vitest";
import type { QueryLog } from "@kg/core";
import { DEFAULT_WEIGHTS, feedbackPairs, formatLearnReport, learnWeights, pairAccuracy, type Features } from "../src/index.js";

const f = (o: Partial<Features>): Record<string, number> => ({ rerank: 0.5, fusion: 0.5, freshness: 1, authority: 0.5, proximity: 0, popularity: 0, verified: 0, status: 0, ...o });

/**
 * Readers keep preferring the authoritative page (an ADR or a runbook) over a chattier result the
 * reranker likes slightly more. The current weights put the chatty one first.
 */
function logs(n: number, seed = 1): QueryLog[] {
  let x = seed;
  const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
  const out: QueryLog[] = [];
  for (let i = 0; i < n; i++) {
    const noise = rnd() * 0.05;
    out.push({
      id: `q${String(i).padStart(3, "0")}`, projectId: "p", tool: "ask_context", query: `q${i}`, at: "2026-12-01T00:00:00.000Z",
      resultIds: ["chatty", "other", "adr"],
      features: {
        chatty: f({ rerank: 0.75 + noise, authority: 0.2 }),
        other: f({ rerank: 0.5, authority: 0.3 }),
        adr: f({ rerank: 0.55, authority: 0.95 }),
      },
      helpful: ["adr"], unhelpful: ["chatty"],
    });
  }
  return out;
}

describe("learning to rank", () => {
  it("builds pairs from feedback, with skipped results above a helpful one at half weight", () => {
    const pairs = feedbackPairs(logs(1));
    expect(pairs).toHaveLength(2);
    expect(pairs.find((p) => p.weight === 1)!.worse.rerank).toBeGreaterThan(0.6);
    expect(pairs.find((p) => p.weight === 0.5)!.worse.authority).toBe(0.3);
  });

  it("proposes nothing without enough feedback", () => {
    const r = learnWeights(logs(3));
    expect(r.recommended).toBe(false);
    expect(r.proposed).toEqual(DEFAULT_WEIGHTS);
    expect(r.reason).toContain("not enough feedback");
  });

  it("moves weight toward what readers found helpful, within bounds", () => {
    const data = logs(150);
    const pairs = feedbackPairs(data);
    expect(pairAccuracy(pairs, DEFAULT_WEIGHTS)).toBeLessThan(0.5);
    const r = learnWeights(data);
    expect(r.recommended).toBe(true);
    expect(r.proposed.authority).toBeGreaterThan(DEFAULT_WEIGHTS.authority);
    expect(r.heldOut.after).toBeGreaterThan(r.heldOut.before);
    for (const k of Object.keys(DEFAULT_WEIGHTS) as Array<keyof typeof DEFAULT_WEIGHTS>) {
      expect(Math.abs(r.proposed[k] - DEFAULT_WEIGHTS[k])).toBeLessThanOrEqual(0.15 + 1e-9);
    }
    expect(r.proposed.statusPenalty).toBeGreaterThanOrEqual(DEFAULT_WEIGHTS.statusPenalty);
    expect(formatLearnReport(r)).toMatch(/authority\s+0\.120\s+0\.\d+/);
  });

  it("never weakens the penalty for contradicted content, even when readers liked it", () => {
    const data = logs(60).map((q) => ({ ...q, features: { ...q.features, adr: { ...q.features!["adr"]!, status: 1 } } }));
    const r = learnWeights(data);
    expect(r.proposed.statusPenalty).toBeGreaterThanOrEqual(DEFAULT_WEIGHTS.statusPenalty);
  });
});
