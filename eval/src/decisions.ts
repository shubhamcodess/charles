import type { ModelSuite } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { Ranker } from "@kg/ranking";
import { Ledger } from "@kg/ledger";
import { loadPacks } from "@kg/connectors";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEstate, type Estate, type EstateDocument } from "./corpus.js";
import { mean } from "./metrics.js";

/**
 * Seeded decision chains for the Phase 2 exit test. Each chain is one fact about one class that
 * changed two to four times, written the way teams write it: a design page first, then later pages,
 * commits and channel notes that replace it. Some chains end in a revert, and some are ingested out
 * of order. No model decides which version holds (D-081): the test checks that the decisions
 * timeline gives an agent every version, dated in decision order, so it can judge for itself.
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
}

export interface DecisionSeed {
  estate: Estate;
  chains: DecisionChain[];
}

/** Thirty chains, two to four versions each; every seventh ends in a revert. */
export function seedDecisionChains(count = 30): DecisionSeed {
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
      id: `chain-${i}`, cls, question: facet.question(cls), versions, extra, current, reverted,
      ...(reverted ? {} : { probe: { daysAgo: age(length - 1) + 20, holds: length - 2 } }),
    });
  }
  return {
    estate: {
      name: "Decision chains",
      sources: [{ id: "wiki", kind: "confluence", name: "wiki" }, { id: "git", kind: "github", name: "repo" }],
      symbols: CLASSES.map((c) => ({ repo: "shop", kind: "class" as const, fqn: `com.shop.${c}`, name: c, path: `src/main/java/com/shop/${c}.java` })),
      documents,
    },
    chains,
  };
}

function hex(i: number, k: number): string {
  return `${(i * 97 + k * 13 + 4096).toString(16)}`.padStart(12, "a");
}

export interface DecisionEvalReport {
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
  failures: Array<{ chain: string; check: string; got?: string; want?: string }>;
}

/** Build the seeded estate and score what the decisions timeline gives an agent for each chain. */
export async function evaluateDecisionChains(
  store: KnowledgeStore,
  models: ModelSuite,
  opts: { seed?: DecisionSeed; at?: number; projectId?: string } = {},
): Promise<DecisionEvalReport> {
  const { seed = seedDecisionChains(), at = Date.now(), projectId = "eval-decisions" } = opts;
  const ids = await buildEstate(store, models.embedder, seed.estate, projectId, at);
  // The same decision wording the runtime loads from the repository's packs.
  const packs = await loadPacks(resolve(dirname(fileURLToPath(import.meta.url)), "../../packs"));
  const ledger = new Ledger(store, models.embedder, { hints: packs.decisionHints() });
  const ranker = new Ranker({ store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions });
  const artToDoc = new Map([...ids].map(([doc, art]) => [art, doc]));
  const segToDoc = new Map<string, string>();
  for (const [docId, artId] of ids) for (const s of await store.listSegmentsByArtifact(artId, true)) segToDoc.set(s.id, docId);

  const failures: DecisionEvalReport["failures"] = [];
  const complete: number[] = [];
  const inOrder: number[] = [];
  const asOfLast: number[] = [];
  const askFirst: number[] = [];
  let flagged = 0;
  let versionEntries = 0;
  let falseFlags = 0;
  for (const c of seed.chains) {
    const t = await ledger.timeline(ranker, projectId, { query: c.question, limit: 20 });
    const docsShown = t.entries.map((e) => (e.artifactId ? artToDoc.get(e.artifactId) : undefined));
    const want = [...c.versions, ...c.extra];
    const missing = want.filter((d) => !docsShown.includes(d));
    complete.push(missing.length ? 0 : 1);
    if (missing.length) failures.push({ chain: c.id, check: "complete", want: missing.join(", ") });

    const positions = c.versions.map((v) => docsShown.indexOf(v)).filter((x) => x >= 0);
    const ordered = positions.every((x, k) => k === 0 || x > positions[k - 1]!);
    inOrder.push(ordered ? 1 : 0);
    if (!ordered) failures.push({ chain: c.id, check: "in order", got: positions.join(",") });

    t.entries.forEach((e, k) => {
      const doc = docsShown[k];
      if (!doc) return;
      if (c.versions.includes(doc)) {
        versionEntries++;
        if (e.decisionWording) flagged++;
      } else if (doc.endsWith("-notes") && e.decisionWording) falseFlags++;
    });

    if (c.probe) {
      const asOf = new Date(at - c.probe.daysAgo * 86_400_000).toISOString();
      const then = await ledger.timeline(ranker, projectId, { query: c.question, limit: 20, asOf });
      const shown = then.entries.map((e) => (e.artifactId ? artToDoc.get(e.artifactId) : undefined)).filter((d): d is string => !!d && c.versions.includes(d));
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
  return {
    chains: seed.chains.length,
    complete: round(mean(complete)),
    inOrder: round(mean(inOrder)),
    asOfLast: round(mean(asOfLast)),
    askCurrentFirst: round(mean(askFirst)),
    wordingFlagged: round(versionEntries ? flagged / versionEntries : 0),
    wordingFalse: falseFlags,
    failures,
  };
}

const round = (x: number) => Math.round(x * 1000) / 1000;

export function formatDecisionReport(r: DecisionEvalReport): string {
  return [
    `Decision chains: ${r.chains} (timeline for the agent; no model decides, D-081)`,
    `  timeline holds every version:            ${(r.complete * 100).toFixed(0)}%`,
    `  versions in decision order:              ${(r.inOrder * 100).toFixed(0)}%`,
    `  as of a past date, last version held then: ${(r.asOfLast * 100).toFixed(0)}%`,
    `  current evidence first (ask_context):    ${(r.askCurrentFirst * 100).toFixed(0)}%`,
    `  version passages flagged as decision wording: ${(r.wordingFlagged * 100).toFixed(0)}%, plain pages flagged: ${r.wordingFalse}`,
  ].join("\n");
}
