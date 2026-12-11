import type { Decision } from "@kg/core";
import type { ModelSuite } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { Ranker } from "@kg/ranking";
import { Ledger } from "@kg/ledger";
import { buildEstate, type Estate, type EstateDocument } from "./corpus.js";
import { mean } from "./metrics.js";

/**
 * Seeded decision chains for the Phase 2 exit test. Each chain is one fact about one class that
 * changed two to four times, written the way teams write it: a design page first, then later pages,
 * commits and channel notes that replace it. Some chains end in a revert, and some are ingested out
 * of order, so supersession has to follow decision dates rather than arrival order.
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
  /** Index into versions of the decision that holds now. */
  current: number;
  /** A date between the last two versions, and which version held then. */
  probe?: { daysAgo: number; holds: number };
  reverted: boolean;
}

export interface DecisionSeed {
  estate: Estate;
  chains: DecisionChain[];
  /** Document ids in the order they are ingested and scanned. */
  scanOrder: string[];
}

/** Thirty chains, two to four versions each; every seventh ends in a revert; every third arrives out of order. */
export function seedDecisionChains(count = 30): DecisionSeed {
  const documents: EstateDocument[] = [];
  const chains: DecisionChain[] = [];
  const scanOrder: string[] = [];
  for (let i = 0; i < count; i++) {
    const cls = CLASSES[i % CLASSES.length]!;
    const facet = FACETS[i % FACETS.length]!;
    const length = 2 + (i % 3);
    const reverted = i % 7 === 3;
    const versions: string[] = [];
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
      chainDocs.push({ id: `c${i}-revert`, source: "git", kind: "commit", title: `Revert "${last.title}"`, daysAgo: 3, commit: hex(i, 9), sections: [{ heading: "message", text: `This reverts the last change to ${cls}.` }] });
    }
    // A page that mentions the class without deciding anything.
    chainDocs.push({ id: `c${i}-notes`, source: "wiki", kind: "page", title: `${cls} notes`, daysAgo: 20 + i, sections: [{ heading: "Overview", text: `${cls} is owned by the platform team. See the runbook for on-call steps.` }] });
    documents.push(...chainDocs);
    const order = chainDocs.map((d) => d.id);
    scanOrder.push(...(i % 3 === 2 ? [...order.slice(0, length).reverse(), ...order.slice(length)] : order));
    const current = reverted ? length - 2 : length - 1;
    chains.push({
      id: `chain-${i}`, cls, question: facet.question(cls), versions, current, reverted,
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
    scanOrder,
  };
}

function hex(i: number, k: number): string {
  return `${(i * 97 + k * 13 + 4096).toString(16)}`.padStart(12, "a");
}

export interface DecisionEvalReport {
  chains: number;
  /** ledger.find with the chain's question: the current decision ranks first. */
  currentFirst: number;
  /** ask_context: the current decision's evidence ranks above every older version's evidence. */
  askCurrentFirst: number;
  /** ledger.find with asOf between the last two versions: the decision that held then ranks first. */
  asOfFirst: number;
  /** Decisions shown as current that are not the current one of their chain (must be 0). */
  supersededAsCurrent: number;
  /** Chain versions that produced no decision at all. */
  missedExtractions: number;
  failures: Array<{ chain: string; check: string; got?: string; want?: string }>;
}

/** Build the seeded estate, scan it with the ledger in arrival order and score the three checks. */
export async function evaluateDecisionChains(
  store: KnowledgeStore,
  models: ModelSuite,
  opts: { seed?: DecisionSeed; at?: number; projectId?: string } = {},
): Promise<DecisionEvalReport> {
  const { seed = seedDecisionChains(), at = Date.now(), projectId = "eval-decisions" } = opts;
  const ids = await buildEstate(store, models.embedder, seed.estate, projectId, at);
  const ledger = new Ledger(store, { embedder: models.embedder, decisions: models.decisions, extractor: models.extractor });
  for (const docId of seed.scanOrder) {
    const segs = await store.listSegmentsByArtifact(ids.get(docId)!, false);
    await ledger.scanSegments(projectId, segs.map((s) => s.id));
  }
  const ranker = new Ranker({ store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions });

  // Which decision came from which document.
  const all = await store.listDecisions(projectId, { limit: 10_000 });
  const segToDoc = new Map<string, string>();
  for (const [docId, artId] of ids) for (const s of await store.listSegmentsByArtifact(artId, true)) segToDoc.set(s.id, docId);
  const byDoc = new Map<string, Decision>();
  for (const d of all) for (const e of d.evidence) if (segToDoc.has(e)) byDoc.set(segToDoc.get(e)!, d);

  const failures: DecisionEvalReport["failures"] = [];
  const currentFirst: number[] = [];
  const askFirst: number[] = [];
  const asOfFirst: number[] = [];
  let missed = 0;
  const expectedCurrent = new Set<string>();
  for (const c of seed.chains) {
    for (const v of c.versions) if (!byDoc.has(v)) {
      missed++;
      failures.push({ chain: c.id, check: "extracted", want: v });
    }
    const want = byDoc.get(c.versions[c.current]!);
    if (want) expectedCurrent.add(want.id);
    const found = await ledger.find(projectId, { query: c.question, limit: 5 });
    const ok = !!want && found[0]?.decision.id === want.id;
    currentFirst.push(ok ? 1 : 0);
    if (!ok) failures.push({ chain: c.id, check: "current first", got: found[0]?.decision.statement, want: want?.statement });

    const pack = await ranker.ask(projectId, { question: c.question, budgetTokens: 3000 });
    const versionSegs = c.versions.map((v) => new Set(byDoc.get(v)?.evidence ?? []));
    const firstHit = pack.items.findIndex((it) => versionSegs.some((s) => s.has(it.segmentId)));
    const firstVersion = firstHit < 0 ? -1 : versionSegs.findIndex((s) => s.has(pack.items[firstHit]!.segmentId));
    askFirst.push(firstVersion === c.current ? 1 : 0);
    if (firstVersion !== c.current) failures.push({ chain: c.id, check: "ask current first", got: firstVersion < 0 ? "none" : c.versions[firstVersion], want: c.versions[c.current] });

    if (c.probe) {
      const asOf = new Date(at - c.probe.daysAgo * 86_400_000).toISOString();
      const then = byDoc.get(c.versions[c.probe.holds]!);
      const r = await ledger.find(projectId, { query: c.question, asOf, limit: 5 });
      const hit = !!then && r[0]?.decision.id === then.id;
      asOfFirst.push(hit ? 1 : 0);
      if (!hit) failures.push({ chain: c.id, check: "as-of first", got: r[0]?.decision.statement, want: then?.statement });
    }
  }
  const current = (await ledger.find(projectId, { limit: 10_000 })).filter((v) => v.current);
  const wrong = current.filter((v) => !expectedCurrent.has(v.decision.id));
  for (const v of wrong) failures.push({ chain: "-", check: "shown as current", got: v.decision.statement });
  const supersededAsCurrent = wrong.length;
  return {
    chains: seed.chains.length,
    currentFirst: round(mean(currentFirst)),
    askCurrentFirst: round(mean(askFirst)),
    asOfFirst: round(mean(asOfFirst)),
    supersededAsCurrent,
    missedExtractions: missed,
    failures,
  };
}

const round = (x: number) => Math.round(x * 1000) / 1000;

export function formatDecisionReport(r: DecisionEvalReport): string {
  return [
    `Decision chains: ${r.chains}`,
    `  current decision first (decisions tool): ${(r.currentFirst * 100).toFixed(0)}%`,
    `  current evidence first (ask_context):   ${(r.askCurrentFirst * 100).toFixed(0)}%`,
    `  decision that held then first (asOf):   ${(r.asOfFirst * 100).toFixed(0)}%`,
    `  superseded decisions shown as current:  ${r.supersededAsCurrent}`,
    `  versions with no decision extracted:    ${r.missedExtractions}`,
  ].join("\n");
}
