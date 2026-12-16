import type { CheckedClaim, LearnReport, LoggedQuery, RankWeights, VerdictInfo, VerificationStateName } from "../api/queries";

export const STATES: Array<{ id: VerificationStateName; label: string; empty: string }> = [
  { id: "drifted", label: "Out of date", empty: "Nothing checked is out of date. Every checked passage still matches the code." },
  { id: "verified", label: "Matches the code", empty: "No passage has been confirmed against the code yet." },
  { id: "unverifiable", label: "Can't be checked", empty: "Every checked passage could be compared with the code." },
];

export const VERDICT: Record<string, { label: string; tone: "ok" | "bad" | undefined }> = {
  supported: { label: "Holds", tone: "ok" },
  contradicted: { label: "Contradicted", tone: "bad" },
  insufficient: { label: "Couldn't check", tone: undefined },
};

export const PREDICATE: Record<string, string> = {
  exists: "Names code",
  calls: "Calls",
  "publishes-to": "Publishes to",
  "consumes-from": "Consumes from",
  "reads-config": "Reads config",
  "exposes-route": "Exposes a route",
  behaviour: "Behaviour",
};

/** Who gave a verdict. Model and agent verdicts are what a model wrote, so the page marks them as AI. */
export const METHOD: Record<VerdictInfo["method"], { label: string; ai: boolean }> = {
  "code-graph": { label: "Code graph", ai: false },
  model: { label: "Model, reading the source", ai: true },
  agent: { label: "Agent", ai: true },
  human: { label: "Person", ai: false },
};

const KEY = /\b[\w.-]+::(?:class|method|field|route|topic|config|file|function|module)::[\w.$-]+(?:::[\w$<>-]+\([^)]*\))?/g;

/** "shop::method::com.shop.LedgerClient::send()" → "LedgerClient.send()"; a class key → its simple name. */
export function codeName(key: string): string {
  const parts = key.split("::");
  if (parts.length < 3) return key;
  const cls = parts[2]!.split(".").pop() ?? parts[2]!;
  return parts[3] ? `${cls}.${parts[3]}` : cls;
}

const IN_CODE: Record<string, string> = {
  calls: "in the code it calls",
  "publishes-to": "in the code it publishes to",
  "consumes-from": "in the code it consumes from",
  "reads-config": "in the code it reads",
  "exposes-route": "in the code it exposes",
};

const plain = (text: string) => text.replace(KEY, (k) => codeName(k)).replace(/\b(?:[a-z]\w*\.)+([A-Z]\w*(?:\.\w+)?)/g, "$1");

/** An evidence line made readable: symbol keys as names, and what the code holds said in words. */
export function readableEvidence(text: string): string {
  const m = /^(calls|publishes-to|consumes-from|reads-config|exposes-route): (.*)$/.exec(text);
  if (m) return `${IN_CODE[m[1]!]} ${plain(m[2]!)}`;
  return plain(text);
}

/** What one claim is about, read from its subject and object rather than repeating the sentence. */
export function claimLine(c: Pick<CheckedClaim, "subject" | "predicate" | "object">): string {
  const subject = codeName(c.subject);
  if (c.predicate === "exists") return c.object ? `${subject}.${c.object}` : subject;
  if (c.predicate === "behaviour") return `what ${subject} does`;
  const object = c.object ? (c.object.includes("::") ? codeName(c.object) : c.object) : "";
  return `${subject} ${(PREDICATE[c.predicate] ?? c.predicate).toLowerCase()} ${object}`.trim();
}

/** A person's or agent's note, without the "human:key-name:" prefix the server stores with it. */
export function verdictNote(evidence?: string): string | undefined {
  const n = evidence?.replace(/^(human|agent)(:[\w.-]+)?(:\s*|$)/, "").trim();
  return n || undefined;
}

export const shortCommit = (c?: string) => (c ? c.slice(0, 7) : undefined);

/** Contradicted claims first; a claim with no verdict yet counts as one nothing could check. */
export function claimOrder(a: CheckedClaim, b: CheckedClaim): number {
  const o: Record<string, number> = { contradicted: 0, insufficient: 1, supported: 2 };
  return (o[a.verdict ?? "insufficient"] ?? 1) - (o[b.verdict ?? "insufficient"] ?? 1);
}

// ---- ranking ----

export const WEIGHTS: Array<{ key: keyof RankWeights; label: string; help: string }> = [
  { key: "rerank", label: "Relevance", help: "How well the passage answers the question, as the reranker reads it" },
  { key: "fusion", label: "Search match", help: "Words and meaning found by full-text and semantic search" },
  { key: "freshness", label: "How recent", help: "Newer passages score higher" },
  { key: "authority", label: "Kind of source", help: "Decision records and runbooks above chat and comments" },
  { key: "proximity", label: "Near the code", help: "Linked to the code the question is about" },
  { key: "popularity", label: "Marked helpful before", help: "Results people and agents marked helpful" },
  { key: "verified", label: "Matches the code", help: "Passages confirmed against the latest code scan" },
  { key: "statusPenalty", label: "Out-of-date penalty", help: "Taken off contradicted or replaced content; learning never lowers it" },
];

export const pct = (x: number) => `${Math.round(x * 100)}%`;

/** One row per weight: the value, the comparison and the change, with bars scaled to the largest. */
export function weightRows(now: RankWeights, other: RankWeights) {
  const max = Math.max(...WEIGHTS.flatMap((w) => [now[w.key], other[w.key]]), 0.01);
  return WEIGHTS.map((w) => ({ ...w, now: now[w.key], other: other[w.key], change: now[w.key] - other[w.key], nowBar: now[w.key] / max, otherBar: other[w.key] / max }));
}

export const signed = (x: number) => (Math.abs(x) < 0.0005 ? "0" : `${x > 0 ? "+" : "−"}${Math.abs(x).toFixed(3)}`);

/** What a dry run means, in words. */
export function learnSummary(r: LearnReport): string {
  if (!r.heldOut.pairs) return r.reason.charAt(0).toUpperCase() + r.reason.slice(1);
  const d = r.heldOut.after - r.heldOut.before;
  const how = Math.abs(d) < 0.005 ? "the same share" : d > 0 ? `${pct(d)} more` : `${pct(-d)} fewer`;
  return `On ${r.heldOut.pairs} held-back pairs, the proposal orders ${how} correctly (${pct(r.heldOut.before)} now, ${pct(r.heldOut.after)} proposed).`;
}

export const TOOL: Record<string, string> = { ask_context: "Ask", search_knowledge: "Search", context_for_code: "Code view" };

export const marks = (q: LoggedQuery) => ({ helpful: q.helpful.length, unhelpful: q.unhelpful.length, results: q.resultIds.length });

/** A passage's claims in a few words for its row: how many, and how many no longer hold. */
export function claimSummary(p: { claims: Array<{ verdict?: string }>; verdict?: { verdict: string } }): string {
  const n = p.claims.length;
  if (!n) return p.verdict ? "checked by hand" : "names no code";
  const bad = p.claims.filter((c) => c.verdict === "contradicted").length;
  return `${n} ${n === 1 ? "claim" : "claims"}${bad ? `, ${bad} contradicted` : ""}`;
}
