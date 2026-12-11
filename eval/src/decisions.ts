import type { ModelSuite } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { Ranker } from "@kg/ranking";
import { Ledger } from "@kg/ledger";
import { loadPacks } from "@kg/connectors";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEstate, type Estate, type EstateDocument } from "./corpus.js";
import { mean } from "./metrics.js";
import { PROSE_CHAINS, type ProseChain } from "./decisions-prose.js";

/**
 * Seeded decision chains for the Phase 2 exit test. Each chain is one fact about one class that
 * changed two to four times, written the way teams write it: a design page first, then later pages,
 * commits and channel notes that replace it. Some chains end in a revert, and some are ingested out
 * of order. No model decides which version holds (D-081): the test checks that the decisions
 * timeline gives an agent every version, dated in decision order, so it can judge for itself.
 * Beside them, ten hand-written histories in free prose (`decisions-prose.ts`, D-083) are scored the
 * same way and reported on their own.
 */

interface Facet {
  question: (cls: string) => string;
  first: (cls: string, v: string) => string;
  change: (cls: string, v: string, was: string) => string;
  values: string[];
}

const FACETS: Facet[] = [
  {
    question: (c) => `Which message broker does ${c} publish its events to?`,
    first: (c, v) => `We decided that ${c} publishes its events to ${v}.`,
    change: (c, v, was) => `From now on ${c} publishes its events to ${v} instead of ${was}.`,
    values: ["Kafka", "RabbitMQ", "Pulsar", "SQS"],
  },
  {
    question: (c) => `How many times does ${c} retry a failed call?`,
    first: (c, v) => `We decided that ${c} retries a failed call ${v} times.`,
    change: (c, v, was) => `We agreed that ${c} retries a failed call ${v} times, no longer ${was}.`,
    values: ["two", "three", "five", "seven"],
  },
  {
    question: (c) => `Which database does ${c} store its records in?`,
    first: (c, v) => `Decision: ${c} stores its records in ${v}.`,
    change: (c, v, was) => `We decided to migrate ${c} records from ${was} to ${v}.`,
    values: ["PostgreSQL", "MySQL", "DynamoDB", "Cassandra"],
  },
  {
    question: (c) => `What request timeout does ${c} use?`,
    first: (c, v) => `We agreed that ${c} uses a request timeout of ${v}.`,
    change: (c, v, was) => `Going forward ${c} uses a request timeout of ${v} instead of ${was}.`,
    values: ["2 seconds", "5 seconds", "10 seconds", "30 seconds"],
  },
  {
    question: (c) => `How does ${c} authenticate its callers?`,
    first: (c, v) => `We decided that ${c} authenticates its callers with ${v}.`,
    change: (c, v, was) => `We decided to replace ${was} with ${v} for how ${c} authenticates its callers.`,
    values: ["API keys", "mutual TLS", "OAuth tokens", "signed JWTs"],
  },
  {
    question: (c) => `Which cache does ${c} use?`,
    first: (c, v) => `We decided that ${c} uses ${v} as its cache.`,
    change: (c, v, was) => `We decided to switch ${c} from ${was} to ${v} as its cache.`,
    values: ["Redis", "Memcached", "Caffeine", "Hazelcast"],
  },
];

const CLASSES = [
  "InvoiceService", "CartController", "ShipmentTracker", "RefundProcessor", "StockLedger", "PriceEngine",
  "CouponValidator", "OrderArchiver", "PaymentRouter", "CustomerDirectory", "ReviewModerator", "SearchIndexer",
  "WishlistStore", "TaxCalculator", "FraudScreen", "ReturnDesk", "LoyaltyLedger", "CatalogImporter",
  "WarehouseRouter", "EmailDispatcher", "ReportBuilder", "SessionKeeper", "AuditTrail", "ImageResizer",
  "ExchangeRates", "DeliverySlots", "GiftCardIssuer", "SupplierPortal", "BundlePlanner", "LabelPrinter",
];

export interface DecisionChain {
  id: string;
  cls: string;
  question: string;
  /** Document ids, oldest first. */
  versions: string[];
  /** Other documents that belong in the timeline (a revert commit). */
  extra: string[];
  /** Index into versions of the decision that holds now. */
  current: number;
  /** A date between the last two versions, and which version held then. */
  probe?: { daysAgo: number; holds: number };
  reverted: boolean;
  /** Generated from templates, or hand-written prose. */
  style: "template" | "prose";
  /** Documents about the subject that decide nothing (must never be flagged as decision wording). */
  noise: string[];
}

export interface DecisionSeed {
  estate: Estate;
  chains: DecisionChain[];
}

/** Thirty template chains, two to four versions each, every seventh ending in a revert; then the prose histories. */
export function seedDecisionChains(count = 30, prose: ProseChain[] = PROSE_CHAINS): DecisionSeed {
  const documents: EstateDocument[] = [];
  const chains: DecisionChain[] = [];
  for (let i = 0; i < count; i++) {
    const cls = CLASSES[i % CLASSES.length]!;
    const facet = FACETS[i % FACETS.length]!;
    const length = 2 + (i % 3);
    const reverted = i % 7 === 3;
    const versions: string[] = [];
    const extra: string[] = [];
    const chainDocs: EstateDocument[] = [];
    // Versions are 40 days apart, the newest 10 days ago.
    const age = (k: number) => 10 + (length - 1 - k) * 40 + (i % 5);
    for (let k = 0; k < length; k++) {
      const v = facet.values[k]!;
      const text = k === 0 ? facet.first(cls, v) : facet.change(cls, v, facet.values[k - 1]!);
      const id = `c${i}-v${k}`;
      const asCommit = k > 0 && (reverted ? k === length - 1 : i % 4 === 1);
      chainDocs.push(
        asCommit
          ? { id, source: "git", kind: "commit", title: `${cls}: ${text.replace(/\.$/, "")}`, daysAgo: age(k), commit: hex(i, k), sections: [{ heading: "message", text: `${text} The change is in ${cls}.` }] }
          : { id, source: "wiki", kind: "page", title: `${cls} ${k === 0 ? "design" : `change ${k}`}`, daysAgo: age(k), sections: [{ heading: "Decision", text: `${text} This applies to ${cls} in every environment.` }] },
      );
      versions.push(id);
    }
    if (reverted) {
      const last = chainDocs[chainDocs.length - 1]!;
      extra.push(`c${i}-revert`);
      chainDocs.push({ id: `c${i}-revert`, source: "git", kind: "commit", title: `Revert "${last.title}"`, daysAgo: 3, commit: hex(i, 9), sections: [{ heading: "message", text: `This reverts the last change to ${cls}.` }] });
    }
    // A page that mentions the class without deciding anything.
    chainDocs.push({ id: `c${i}-notes`, source: "wiki", kind: "page", title: `${cls} notes`, daysAgo: 20 + i, sections: [{ heading: "Overview", text: `${cls} is owned by the platform team. See the runbook for on-call steps.` }] });
    documents.push(...chainDocs);
    const current = reverted ? length - 2 : length - 1;
    chains.push({
      id: `chain-${i}`, cls, question: facet.question(cls), versions, extra, current, reverted, style: "template", noise: [`c${i}-notes`],
      ...(reverted ? {} : { probe: { daysAgo: age(length - 1) + 20, holds: length - 2 } }),
    });
  }
  for (const p of prose) {
    const docs = [...p.versions, ...(p.extra ?? []), ...p.noise];
    documents.push(...(p.reverseIngest ? [...docs].reverse() : docs));
    chains.push({
      id: p.id, cls: p.cls, question: p.question, versions: p.versions.map((d) => d.id), extra: (p.extra ?? []).map((d) => d.id),
      current: p.current, reverted: !!p.extra?.length, style: "prose", noise: p.noise.map((d) => d.id), ...(p.probe ? { probe: p.probe } : {}),
    });
  }
  const classes = [...new Set([...CLASSES, ...prose.map((p) => p.cls)])];
  return {
    estate: {
      name: "Decision chains",
      sources: [
        { id: "wiki", kind: "confluence", name: "wiki" }, { id: "git", kind: "github", name: "repo" }, { id: "gh", kind: "github", name: "pull requests" },
        { id: "jira", kind: "jira", name: "tickets" }, { id: "notes", kind: "folder", name: "meeting notes" },
      ],
      symbols: classes.map((c) => ({ repo: "shop", kind: "class" as const, fqn: `com.shop.${c}`, name: c, path: `src/main/java/com/shop/${c}.java` })),
      documents,
    },
    chains,
  };
}

function hex(i: number, k: number): string {
  return `${(i * 97 + k * 13 + 4096).toString(16)}`.padStart(12, "a");
}

export interface DecisionScores {
  chains: number;
  /** Timeline for the chain's question holds every version (and its revert commit). */
  complete: number;
  /** Those versions appear in decision order with their own dates. */
  inOrder: number;
  /** With asOf between the last two versions, the last version shown is the one that held then. */
  asOfLast: number;
  /** ask_context: the current version's evidence ranks above every older version's evidence. */
  askCurrentFirst: number;
  /** Version passages flagged as decision wording, and plain pages wrongly flagged. */
  wordingFlagged: number;
  wordingFalse: number;
}

export interface DecisionEvalReport extends DecisionScores {
  /** The template chains alone and the hand-written prose histories alone. */
  template: DecisionScores;
  prose: DecisionScores;
  failures: Array<{ chain: string; check: string; got?: string; want?: string }>;
}

/** Build the seeded estate and score what the decisions timeline gives an agent for each chain. */
export async function evaluateDecisionChains(
  store: KnowledgeStore,
  models: ModelSuite,
  opts: { seed?: DecisionSeed; at?: number; projectId?: string } = {},
): Promise<DecisionEvalReport> {
  const { seed = seedDecisionChains(), at = Date.now(), projectId = "eval-decisions" } = opts;
  const segToDoc = new Map<string, string>();
  const ids = await buildEstate(store, models.embedder, seed.estate, projectId, at, segToDoc);
  // The same decision wording the runtime loads from the repository's packs.
  const packs = await loadPacks(resolve(dirname(fileURLToPath(import.meta.url)), "../../packs"));
  const ledger = new Ledger(store, models.embedder, { hints: packs.decisionHints() });
  const ranker = new Ranker({ store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions });
  // A passage is mapped through its segment, because revisions of one page share an artifact.
  const artToDoc = new Map([...ids].map(([doc, art]) => [art, doc]));
  const docOf = (e: { type: string; id: string; artifactId?: string }) => (e.type === "passage" ? segToDoc.get(e.id) : undefined) ?? (e.artifactId ? artToDoc.get(e.artifactId) : undefined);

  const failures: DecisionEvalReport["failures"] = [];
  const tally = { template: newTally(), prose: newTally() };
  for (const c of seed.chains) {
    const { complete, inOrder, asOfLast, askFirst } = tally[c.style];
    const counts = tally[c.style];
    const t = await ledger.timeline(ranker, projectId, { query: c.question, limit: 20 });
    const docsShown = t.entries.map(docOf);
    const want = [...c.versions, ...c.extra];
    const missing = want.filter((d) => !docsShown.includes(d));
    complete.push(missing.length ? 0 : 1);
    if (missing.length) failures.push({ chain: c.id, check: "complete", want: missing.join(", ") });

    // A version may come back as several passages; its first one marks where it sits.
    const positions = c.versions.map((v) => docsShown.indexOf(v)).filter((x) => x >= 0);
    const ordered = positions.every((x, k) => k === 0 || x > positions[k - 1]!);
    inOrder.push(ordered ? 1 : 0);
    if (!ordered) failures.push({ chain: c.id, check: "in order", got: positions.join(",") });

    t.entries.forEach((e, k) => {
      const doc = docsShown[k];
      if (!doc) return;
      if (c.versions.includes(doc)) {
        counts.versionEntries++;
        if (e.decisionWording) counts.flagged++;
      } else if (c.noise.includes(doc) && e.decisionWording) {
        counts.falseFlags++;
        failures.push({ chain: c.id, check: "noise flagged", got: doc });
      }
    });

    if (c.probe) {
      const asOf = new Date(at - c.probe.daysAgo * 86_400_000).toISOString();
      const then = await ledger.timeline(ranker, projectId, { query: c.question, limit: 20, asOf });
      const shown = then.entries.map(docOf).filter((d): d is string => !!d && c.versions.includes(d));
      const ok = shown.at(-1) === c.versions[c.probe.holds];
      asOfLast.push(ok ? 1 : 0);
      if (!ok) failures.push({ chain: c.id, check: "as-of last", got: shown.at(-1), want: c.versions[c.probe.holds] });
    }

    const pack = await ranker.ask(projectId, { question: c.question, budgetTokens: 3000 });
    const firstHit = pack.items.map((it) => segToDoc.get(it.segmentId)).find((d) => !!d && c.versions.includes(d));
    const okAsk = firstHit === c.versions[c.current];
    askFirst.push(okAsk ? 1 : 0);
    if (!okAsk) failures.push({ chain: c.id, check: "ask current first", got: firstHit ?? "none", want: c.versions[c.current] });
  }
  const all: Tally = {
    complete: [...tally.template.complete, ...tally.prose.complete], inOrder: [...tally.template.inOrder, ...tally.prose.inOrder],
    asOfLast: [...tally.template.asOfLast, ...tally.prose.asOfLast], askFirst: [...tally.template.askFirst, ...tally.prose.askFirst],
    flagged: tally.template.flagged + tally.prose.flagged, versionEntries: tally.template.versionEntries + tally.prose.versionEntries,
    falseFlags: tally.template.falseFlags + tally.prose.falseFlags,
  };
  return { ...scores(all), template: scores(tally.template), prose: scores(tally.prose), failures };
}

interface Tally {
  complete: number[];
  inOrder: number[];
  asOfLast: number[];
  askFirst: number[];
  flagged: number;
  versionEntries: number;
  falseFlags: number;
}

function newTally(): Tally {
  return { complete: [], inOrder: [], asOfLast: [], askFirst: [], flagged: 0, versionEntries: 0, falseFlags: 0 };
}

function scores(t: Tally): DecisionScores {
  return {
    chains: t.complete.length,
    complete: round(mean(t.complete)),
    inOrder: round(mean(t.inOrder)),
    asOfLast: round(mean(t.asOfLast)),
    askCurrentFirst: round(mean(t.askFirst)),
    wordingFlagged: round(t.versionEntries ? t.flagged / t.versionEntries : 0),
    wordingFalse: t.falseFlags,
  };
}

const round = (x: number) => Math.round(x * 1000) / 1000;

export function formatDecisionReport(r: DecisionEvalReport): string {
  const pct = (x: number) => `${(x * 100).toFixed(0)}%`.padStart(5);
  const row = (label: string, f: (x: DecisionScores) => string) => `  ${label.padEnd(44)}${f(r)}   ${f(r.template)}   ${f(r.prose)}`;
  return [
    `Decision chains: ${r.chains} (${r.template.chains} template, ${r.prose.chains} prose; timeline for the agent, no model decides, D-081)`,
    `  ${"".padEnd(44)}  all   templ   prose`,
    row("timeline holds every version", (x) => pct(x.complete)),
    row("versions in decision order", (x) => pct(x.inOrder)),
    row("as of a past date, last version held then", (x) => pct(x.asOfLast)),
    row("current evidence first (ask_context)", (x) => pct(x.askCurrentFirst)),
    row("version passages flagged as decision wording", (x) => pct(x.wordingFlagged)),
    row("plain pages flagged", (x) => String(x.wordingFalse).padStart(5)),
    ...(r.failures.length ? ["  failures:", ...r.failures.map((f) => `    ${f.chain} ${f.check}${f.got !== undefined ? ` got ${f.got}` : ""}${f.want !== undefined ? ` want ${f.want}` : ""}`)] : []),
  ].join("\n");
}
