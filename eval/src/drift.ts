import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelSuite } from "@kg/inference";
import { StaticCodeGraph, codeSymbol, syncCodeRefs, type CodeFact, type CodeSymbol } from "@kg/linking";
import { Verifier, extractAndStoreClaims } from "@kg/ledger";
import { Ranker } from "@kg/ranking";
import { exportSnapshot, importSnapshot } from "@kg/snapshot";
import { MemoryStore, type KnowledgeStore } from "@kg/store";
import { buildEstate, type Estate, type EstateDocument, type GoldenSet } from "./corpus.js";
import { evaluate, type EvalReport, type Models } from "./harness.js";

/**
 * Planted stale facts for the Phase 3 exit test. A small code estate changed between two scans:
 * methods were renamed, a gateway class was removed, topics, config keys, routes and callees moved,
 * and retry behaviour changed. For each service there is one page that still matches the code and
 * one that describes it as it was. The stale page is the newer one, so its date cannot give it away.
 */

const NOUNS = [
  "Order", "Invoice", "Shipment", "Cart", "Refund", "Payment", "Customer", "Coupon", "Stock", "Return",
  "Review", "Wishlist", "Voucher", "Parcel", "Ledger", "Quote", "Booking", "Ticket", "Basket", "Receipt",
  "Account", "Address", "Catalog", "Discount", "Fulfilment", "Label", "Manifest", "Pallet", "Pricing", "Rating",
  "Session", "Subscription", "Supplier", "Tariff", "Transfer", "Vendor", "Warehouse", "Delivery", "Dispute", "Bundle",
];

export const DRIFT_TYPES = ["member-renamed", "class-removed", "topic", "config", "route", "callee", "behaviour-negation", "behaviour-number"] as const;
export type DriftType = (typeof DRIFT_TYPES)[number];

export interface DriftSeed {
  oldSymbols: CodeSymbol[];
  newSymbols: CodeSymbol[];
  facts: CodeFact[];
  sources: Record<string, string>;
  estate: Estate;
  planted: Array<{ docId: string; stale: boolean; type: DriftType | "neutral"; service: string; question?: string }>;
}

export function seedDrift(services = 40): DriftSeed {
  const repo = "shop";
  const oldSymbols: CodeSymbol[] = [];
  const newSymbols: CodeSymbol[] = [];
  const facts: CodeFact[] = [];
  const sources: Record<string, string> = {};
  const documents: EstateDocument[] = [];
  const planted: DriftSeed["planted"] = [];
  const cls = (name: string) => codeSymbol({ repo, kind: "class", fqn: `com.shop.${name}`, name, commit: "c2" });
  const method = (owner: string, m: string) => codeSymbol({ repo, kind: "method", fqn: `com.shop.${owner}`, name: m, member: m, params: "", commit: "c2" });
  const n = Math.min(services, NOUNS.length);
  for (let i = 0; i < n; i++) {
    const N = NOUNS[i]!;
    const lo = N.toLowerCase();
    const next = NOUNS[(i + 1) % n]!;
    const other = NOUNS[(i + 2) % n]!;
    const svc = cls(`${N}Service`);
    const handle = method(`${N}Service`, `handle${N}`);
    const client = cls(`${N}Client`);
    const send = method(`${N}Client`, "send");
    const ctl = cls(`${N}Controller`);
    const policy = cls(`${N}RetryPolicy`);
    const current = [svc, handle, client, send, ctl, policy];
    newSymbols.push(...current);
    // The old scan had the old method name and a gateway that is gone now.
    oldSymbols.push(...current.map((s) => ({ ...s, commit: "c1" })), { ...method(`${N}Service`, `process${N}`), commit: "c1" }, { ...cls(`Legacy${N}Gateway`), commit: "c1" });
    facts.push(
      { subject: handle.symbolKey, predicate: "calls", object: method(`${next}Client`, "send").symbolKey },
      { subject: handle.symbolKey, predicate: "publishes-to", object: `${lo}.events.v2` },
      { subject: svc.symbolKey, predicate: "reads-config", object: `${lo}.timeout-ms` },
      { subject: ctl.symbolKey, predicate: "exposes-route", object: `GET /${lo}s/{id}` },
      { subject: ctl.symbolKey, predicate: "exposes-route", object: `POST /${lo}s` },
    );
    sources[policy.symbolKey] = `public class ${N}RetryPolicy {\n  // Retries failed ${lo} calls 5 times with exponential backoff.\n  static final int MAX_ATTEMPTS = 5;\n}`;

    const type = DRIFT_TYPES[i % DRIFT_TYPES.length]!;
    const pair: Record<DriftType, { q: string; fresh: string; stale: string }> = {
      "member-renamed": { q: `Which method submits a ${lo}?`, fresh: `To submit a ${lo}, call ${N}Service.handle${N} with the request.`, stale: `To submit a ${lo}, call ${N}Service.process${N} with the request.` },
      "class-removed": { q: `What do ${lo} payments go through?`, fresh: `${N} payments go through ${N}Client before settlement.`, stale: `${N} payments go through Legacy${N}Gateway before settlement.` },
      topic: { q: `Which topic does ${N}Service publish to?`, fresh: `${N}Service.handle${N} publishes an event to topic ${lo}.events.v2 when it finishes.`, stale: `${N}Service.handle${N} publishes an event to topic ${lo}.events.v1 when it finishes.` },
      config: { q: `Which config key sets the ${lo} timeout?`, fresh: `${N}Service reads the config key ${lo}.timeout-ms at startup.`, stale: `${N}Service reads the config key ${lo}.timeout-seconds at startup.` },
      route: { q: `Which route looks up a ${lo}?`, fresh: `${N}Controller exposes GET /${lo}s/{id} for lookups.`, stale: `${N}Controller exposes GET /api/${lo}/{id} for lookups.` },
      callee: { q: `Who does ${N}Service notify after handling a ${lo}?`, fresh: `${N}Service.handle${N} calls ${next}Client.send to notify ${next.toLowerCase()} processing.`, stale: `${N}Service.handle${N} calls ${other}Client.send to notify ${other.toLowerCase()} processing.` },
      "behaviour-negation": { q: `Does ${N}RetryPolicy retry failed ${lo} calls?`, fresh: `${N}RetryPolicy retries failed ${lo} calls with exponential backoff.`, stale: `${N}RetryPolicy does not retry failed ${lo} calls.` },
      "behaviour-number": { q: `How many times does ${N}RetryPolicy retry failed ${lo} calls?`, fresh: `${N}RetryPolicy retries failed ${lo} calls 5 times with exponential backoff.`, stale: `${N}RetryPolicy retries failed ${lo} calls 3 times with exponential backoff.` },
    };
    const p = pair[type];
    documents.push(
      { id: `fresh-${lo}`, source: "wiki", kind: "page", title: `${N} service guide`, daysAgo: 120, sections: [{ heading: "How it works", text: p.fresh }] },
      { id: `stale-${lo}`, source: "wiki", kind: "page", title: `${N} service notes`, daysAgo: 20, sections: [{ heading: "How it works", text: p.stale }] },
    );
    planted.push({ docId: `fresh-${lo}`, stale: false, type, service: N, question: p.q }, { docId: `stale-${lo}`, stale: true, type, service: N, question: p.q });
    if (i % 2 === 0) {
      // Pages that name code but make no checkable claim, and pages with no code at all.
      documents.push({ id: `neutral-${lo}`, source: "wiki", kind: "page", title: `${N} team page`, daysAgo: 60, sections: [{ heading: "Team", text: `The ${lo} team owns ${N}Service and meets on Tuesdays to plan the next release.` }] });
      planted.push({ docId: `neutral-${lo}`, stale: false, type: "neutral", service: N });
    }
  }
  return {
    oldSymbols, newSymbols, facts, sources, planted,
    estate: { name: "drift", sources: [{ id: "wiki", kind: "confluence", name: "wiki" }], documents },
  };
}

export interface DriftReport {
  stalePlanted: number;
  staleFound: number;
  detection: number;
  cleanPages: number;
  falseAlarms: number;
  falseAlarmRate: number;
  byType: Record<string, { planted: number; found: number }>;
  /** Questions where the stale page ranked above the current one in ask_context, without and with the code check. */
  staleAboveFresh: { without: number; with: number; questions: number };
  missed: Array<{ docId: string; type: string; state: string }>;
}

export async function evaluateDrift(store: KnowledgeStore, models: ModelSuite, opts: { seed?: DriftSeed; projectId?: string; at?: number } = {}): Promise<{ report: DriftReport; ids: Map<string, string> }> {
  const { seed = seedDrift(), projectId = "eval-drift", at = Date.now() } = opts;
  await store.init();
  await syncCodeRefs(store, projectId, new StaticCodeGraph(seed.oldSymbols));
  const graph = new StaticCodeGraph(seed.newSymbols, seed.sources, seed.facts);
  await syncCodeRefs(store, projectId, graph);
  const ids = await buildEstate(store, models.embedder, seed.estate, projectId, at);
  const segOf = new Map<string, string[]>();
  for (const [doc, art] of ids) segOf.set(doc, (await store.listSegmentsByArtifact(art)).map((s) => s.id));
  await extractAndStoreClaims(store, projectId, [...segOf.values()].flat());
  const report = await measureDrift(store, models, graph, seed, ids, projectId);
  return { report, ids };
}

/** Measure on a store that already holds the drift estate (also used after a snapshot round trip). */
export async function measureDrift(store: KnowledgeStore, models: ModelSuite, graph: StaticCodeGraph, seed: DriftSeed, ids: Map<string, string>, projectId: string): Promise<DriftReport> {
  const segOf = new Map<string, string[]>();
  for (const [doc, art] of ids) segOf.set(doc, (await store.listSegmentsByArtifact(art)).map((s) => s.id));

  // Ranking first, before anything is verified: the stale page is newer, so it tends to win.
  const plain = new Ranker({ store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions });
  const verifier = new Verifier({ store, codeGraphFor: async () => graph, decisions: models.decisions });
  const checked = new Ranker({
    store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions,
    verify: (pid, segs, deadline) => verifier.verifySegments(pid, segs, { deadline }), verifyBudgetMs: 5000,
  });
  const staleAbove = async (r: Ranker) => {
    let n = 0;
    let q = 0;
    for (const p of seed.planted.filter((x) => x.stale)) {
      const fresh = new Set(segOf.get(`fresh-${p.service.toLowerCase()}`) ?? []);
      const stale = new Set(segOf.get(p.docId) ?? []);
      const pack = await r.ask(projectId, { question: p.question!, budgetTokens: 3000 });
      const fi = pack.items.findIndex((i) => fresh.has(i.segmentId));
      const si = pack.items.findIndex((i) => stale.has(i.segmentId));
      q++;
      if (si >= 0 && (fi < 0 || si < fi)) n++;
    }
    return { n, q };
  };
  const without = await staleAbove(plain);
  const withCheck = await staleAbove(checked);

  // Then a full sweep, as `kg verify --all` would run it.
  const all = [...segOf.values()].flat();
  const results = new Map((await verifier.verifySegments(projectId, all)).map((r) => [r.segmentId, r.state]));
  const byType: DriftReport["byType"] = {};
  let staleFound = 0;
  let falseAlarms = 0;
  const missed: DriftReport["missed"] = [];
  for (const p of seed.planted) {
    const states = (segOf.get(p.docId) ?? []).map((s) => results.get(s) ?? "unverified");
    const drifted = states.includes("drifted");
    if (p.stale) {
      const t = (byType[p.type] ??= { planted: 0, found: 0 });
      t.planted++;
      if (drifted) {
        staleFound++;
        t.found++;
      } else missed.push({ docId: p.docId, type: p.type, state: states.join(",") });
    } else if (drifted) falseAlarms++;
  }
  const stalePlanted = seed.planted.filter((p) => p.stale).length;
  const cleanPages = seed.planted.length - stalePlanted;
  return {
    stalePlanted, staleFound, detection: staleFound / stalePlanted,
    cleanPages, falseAlarms, falseAlarmRate: falseAlarms / cleanPages,
    byType, staleAboveFresh: { without: without.n, with: withCheck.n, questions: without.q }, missed,
  };
}

export function formatDriftReport(r: DriftReport): string {
  const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
  return [
    `stale facts: ${r.staleFound}/${r.stalePlanted} found (${pct(r.detection)}), false alarms ${r.falseAlarms}/${r.cleanPages} (${pct(r.falseAlarmRate)})`,
    ...Object.entries(r.byType).map(([t, v]) => `  ${t.padEnd(20)} ${v.found}/${v.planted}`),
    `stale page above the current one in ask_context: ${r.staleAboveFresh.without}/${r.staleAboveFresh.questions} without the code check, ${r.staleAboveFresh.with} with it`,
  ].join("\n");
}

export interface RoundTripReport {
  before: Pick<EvalReport["systems"][number], "ndcg10" | "recall20" | "mrr">;
  after: Pick<EvalReport["systems"][number], "ndcg10" | "recall20" | "mrr">;
  drift?: { before: number; after: number };
  same: boolean;
}

/** Build the retrieval estate, export it, import into an empty store, and score both the same way. */
export async function snapshotRoundTrip(models: Models & { embedder: ModelSuite["embedder"] }, estate: Estate, golden: GoldenSet): Promise<RoundTripReport> {
  const a = new MemoryStore();
  const first = await evaluate(a, models, estate, golden, { projectId: "eval-snap" });
  const docToArt = new Map<string, string>();
  for (const d of estate.documents) {
    const arts = await a.listArtifacts("eval-snap");
    const hit = arts.find((x) => x.externalId === `${d.kind}:${d.id}`);
    if (hit) docToArt.set(d.id, hit.id);
  }
  const dir = join(await mkdtemp(join(tmpdir(), "kg-eval-snap-")), "s");
  try {
    await exportSnapshot(a, "eval-snap", dir);
    const b = new MemoryStore();
    await b.init();
    await importSnapshot(b, dir, { embedding: { model: models.embedder.model, dimensions: models.embedder.dimensions } });
    const second = await evaluate(b, models, estate, golden, { projectId: "eval-snap", docToArt });
    const full = (r: EvalReport) => r.systems.find((s) => s.system === "full") ?? r.systems[0]!;
    const pick = (r: EvalReport) => ({ ndcg10: full(r).ndcg10, recall20: full(r).recall20, mrr: full(r).mrr });
    const before = pick(first);
    const after = pick(second);
    const same = Math.abs(before.ndcg10 - after.ndcg10) < 1e-9 && Math.abs(before.recall20 - after.recall20) < 1e-9 && Math.abs(before.mrr - after.mrr) < 1e-9;
    return { before, after, same };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The drift test on an imported snapshot of the drift project scores the same. */
export async function driftRoundTrip(models: ModelSuite, seed = seedDrift()): Promise<{ before: DriftReport; after: DriftReport }> {
  const a = new MemoryStore();
  const { report: before, ids } = await evaluateDrift(a, models, { seed, projectId: "eval-drift" });
  // The snapshot carries claims and cached verdicts, so detection on the import must match. (The
  // "without" ranking differs by design: imported segments already carry their verification state.)
  const dir = join(await mkdtemp(join(tmpdir(), "kg-eval-drift-")), "s");
  try {
    await exportSnapshot(a, "eval-drift", dir);
    const b = new MemoryStore();
    await b.init();
    await importSnapshot(b, dir, { embedding: { model: models.embedder.model, dimensions: models.embedder.dimensions } });
    const graph = new StaticCodeGraph(seed.newSymbols, seed.sources, seed.facts);
    const after = await measureDrift(b, models, graph, seed, ids, "eval-drift");
    return { before, after };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
