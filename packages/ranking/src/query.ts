import type { DecisionModel } from "@kg/inference";
import type { Instant } from "@kg/core";
import type { Lexicon } from "@kg/linking";

export const INTENTS = ["how-it-works", "why-history", "which-decision", "how-to", "who-owns", "where-documented"] as const;
export type Intent = (typeof INTENTS)[number];


export interface QueryAnchor {
  id: string;
  type: "coderef" | "entity";
  kind: string;
  term: string;
  repo?: string;
}

export interface UnderstoodQuery {
  text: string;
  anchors: QueryAnchor[];
  /** Ambiguous names: all candidates are kept as anchors, but they weigh less. */
  ambiguous: string[];
  intent: Intent;
  intentConfidence: number;
  history: boolean;
  asOf?: Instant;
}

const HISTORY_WORDS = /\b(originally|initially|at first|used to|previously|history|historically|evolv\w*|over time|why did|was (?:it|this) changed|before (?:the|we)|back when)\b/i;
const AS_OF = /\b(?:as of|as at|on|in|before)\s+(\d{4}-\d{2}(?:-\d{2})?)\b/i;

/**
 * Understand a question with no LLM: lexicon matches give anchors, a time-word scan gives history
 * or a point in time, and one choose() call on the decision model routes the intent.
 */
export async function understandQuery(text: string, lexicon: Lexicon, decisions?: DecisionModel): Promise<UnderstoodQuery> {
  const anchors = new Map<string, QueryAnchor>();
  const ambiguous: string[] = [];
  for (const m of lexicon.match(text)) {
    const targets = new Set(m.entries.map((e) => e.targetId));
    if (targets.size > 1) ambiguous.push(m.surface);
    for (const e of m.entries) anchors.set(e.targetId, { id: e.targetId, type: e.targetType, kind: e.kind, term: m.surface, ...(e.repo ? { repo: e.repo } : {}) });
  }
  let asOf: Instant | undefined;
  const d = AS_OF.exec(text);
  if (d) {
    const iso = d[1]!.length === 7 ? `${d[1]}-28` : d[1]!;
    const t = Date.parse(`${iso}T23:59:59.999Z`);
    if (!Number.isNaN(t)) asOf = new Date(t).toISOString();
  }
  let intent: Intent = HISTORY_WORDS.test(text) ? "why-history" : "how-it-works";
  let intentConfidence = 0.5;
  if (decisions) {
    // Labels are the intent ids; the decision model is trained (or hinted) on exactly these.
    const r = await decisions.choose(text, [...INTENTS]);
    if ((INTENTS as readonly string[]).includes(r.label)) {
      intent = r.label as Intent;
      intentConfidence = r.probabilities[r.label] ?? 0.5;
    }
  }
  const history = HISTORY_WORDS.test(text) || intent === "why-history";
  return { text, anchors: [...anchors.values()], ambiguous, intent, intentConfidence, history, ...(asOf ? { asOf } : {}) };
}
