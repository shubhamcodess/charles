/**
 * Phase 4 exit check: are questions whose answer sits in a diagram, a picture or a meeting
 * recording answered about as well as questions whose answer sits in a page?
 *
 * A folder is generated with, per service, a design page, a diagram file (Mermaid, PlantUML or
 * draw.io in turn), an architecture picture and a meeting recording, each holding a fact the
 * others do not. It is read through the real folder sync and media step, so the same code path as
 * a real folder runs. With fake models the pictures are read from sidecar files and the recordings
 * from subtitle files, so this measures the plumbing (parsing, moments, citations, ranking of
 * media segments), not the vision or speech models. With real models the pictures are rendered
 * diagrams and the meetings are spoken by system voices (`media-files.ts`), with no sidecars, so the
 * vision, OCR and speech models are what is tested.
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { now } from "@kg/core";
import type { ModelSuite } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { packsFrom } from "@kg/connectors";
import { MediaExpander, SyncService } from "@kg/pipeline";
import { Ranker } from "@kg/ranking";
import { mean, ndcgAt, recallAt } from "./metrics.js";
import { assertRealMediaTools, renderDiagramPng, speakMeeting } from "./media-files.js";

export type MediaGroup = "text" | "diagram" | "image" | "meeting";

export interface MediaQuestion {
  id: string;
  group: MediaGroup;
  question: string;
  /** Folder path of the file that answers it. */
  relevant: string;
  /** For meetings: the second at which the answer is said. */
  at?: number;
}

const NAMES = ["Ledger", "Refund", "Invoice", "Shipment", "Catalog", "Coupon", "Wallet", "Payout", "Stock", "Tax", "Fraud", "Loyalty", "Quote", "Basket", "Return", "Notice"];
const THINGS = ["bank", "carrier", "warehouse", "pricing", "address", "currency", "email", "sms", "audit", "search", "rating", "label", "export", "import", "billing", "report"];
const TABLES = ["entries", "requests", "lines", "parcels", "items", "codes", "balances", "transfers", "levels", "rates", "scores", "points", "offers", "carts", "parcels", "letters"];
const SPEAKERS = ["Asha", "Ravi", "Meera", "Tom"];
const VOICES = ["Samantha", "Rishi", "Karen", "Daniel"];
/** Small talk that fills each spoken turn, so a recording has no long silences for Whisper to fill. */
const FILLER = [
  "The staging cluster was flaky on Monday but it recovered after the node pool restart.",
  "Please update your tickets before the planning session so the board is accurate.",
  "We still need a volunteer to write up the notes from the incident review.",
  "The design review for the search page moved to Thursday afternoon.",
  "Remember that the holiday freeze starts in three weeks, so plan the risky changes early.",
  "The new joiners start next Monday and they will shadow the on-call engineer.",
  "Dashboards for the release are linked in the team channel.",
  "Let's keep the demo short this time and leave room for questions.",
];
const filler = (k: number) => [0, 1, 2, 3].map((j) => FILLER[(k * 3 + j) % FILLER.length]!).join(" ");

export type MediaFiles = "sidecar" | "real";

const ts = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;

export async function seedMediaFolder(services = 12, files: MediaFiles = "sidecar"): Promise<{ folder: string; questions: MediaQuestion[] }> {
  if (files === "real") await assertRealMediaTools();
  const folder = await mkdtemp(join(tmpdir(), "kg-eval-media-"));
  const questions: MediaQuestion[] = [];
  for (let i = 0; i < services; i++) {
    const name = NAMES[i % NAMES.length]!;
    const svc = `${name}Service`;
    const thing = THINGS[i % THINGS.length]!;
    const table = TABLES[i % TABLES.length]!;
    const peer = `${NAMES[(i + 3) % NAMES.length]!}Service`;
    const store = `${name}Store`;
    const topic = `${name.toLowerCase()}.${thing}-changed`;
    const retries = 3 + (i % 5);
    const timeout = 20 + i * 5;
    const slug = name.toLowerCase();

    // Page: only the retry policy.
    await writeFile(join(folder, `${slug}-design.md`), `# ${svc} design\n\n## Retries\n\n${svc} retries failed ${thing} calls ${retries} times with exponential backoff before giving up.\n\n## Ownership\n\nThe team reviews this page every quarter.\n`);
    questions.push({ id: `${slug}-text`, group: "text", question: `How many times does ${svc} retry failed ${thing} calls?`, relevant: `${slug}-design.md` });

    // Diagram file: what it writes and where.
    const fmt = i % 3;
    const diagramFile = fmt === 0 ? `${slug}-flow.mmd` : fmt === 1 ? `${slug}-components.puml` : `${slug}-architecture.drawio`;
    const edgeLabel = `writes ${table} rows`;
    const diagram =
      fmt === 0
        ? `flowchart LR\n  S[${svc}] -->|${edgeLabel}| D[(${store})]\n  S -->|POST /${slug}/sync| P[${peer}]\n`
        : fmt === 1
          ? `@startuml\ncomponent [${svc}] as s\ndatabase "${store}" as d\ns --> d : ${edgeLabel}\ns -> ${peer} : POST /${slug}/sync\n@enduml\n`
          : `<mxfile><diagram name="p"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="s" value="${svc}" vertex="1" parent="1"/><mxCell id="d" value="${store}" vertex="1" parent="1"/><mxCell id="p" value="${peer}" vertex="1" parent="1"/><mxCell id="e1" value="${edgeLabel}" edge="1" source="s" target="d" parent="1"/><mxCell id="e2" value="POST /${slug}/sync" edge="1" source="s" target="p" parent="1"/></root></mxGraphModel></diagram></mxfile>`;
    await writeFile(join(folder, diagramFile), diagram);
    questions.push({ id: `${slug}-diagram`, group: "diagram", question: `Where does ${svc} write its ${table} rows?`, relevant: diagramFile });

    // Picture: the topic it publishes to (a whiteboard photo of the event flow).
    const png = `${slug}-events.png`;
    if (files === "real") await renderDiagramPng(join(folder, png), { title: `Event flow for ${svc}`, from: svc, to: "Kafka", label: `publishes topic ${topic}` });
    else {
      await writeFile(join(folder, png), `png-${slug}`);
      await writeFile(`${join(folder, png)}.json`, JSON.stringify({
        kind: "architecture-diagram", caption: `Event flow for ${svc}`, labels: [svc, "Kafka", topic],
        nodes: [svc, "Kafka"], edges: [{ from: svc, to: "Kafka", label: `publishes topic ${topic}` }], ocrText: "",
      }));
    }
    questions.push({ id: `${slug}-image`, group: "image", question: `Which topic does ${svc} publish its events to?`, relevant: png });

    // Meeting: the timeout, agreed a little after the start, among talk about other things.
    const audio = `${slug}-sync-meeting.m4a`;
    const decisionAt = 30 * (1 + (i % 4));
    const turns: Array<[number, string]> = [];
    for (let t = 0; t < 180; t += 30) {
      turns.push([t, t === decisionAt
        ? `For ${svc} let's go with a ${timeout} second timeout on the ${thing} calls.`
        : `We went over the release checklist and the on-call rota for week ${t / 30 + 1}.`]);
    }
    if (files === "real") await speakMeeting(join(folder, audio), turns.map(([t, text], k) => ({ voice: VOICES[k % VOICES.length]!, text: `${text} ${filler(i * 6 + t / 30)}` })));
    else {
      await writeFile(join(folder, audio), `audio-${slug}`);
      await writeFile(join(folder, audio.replace(/\.m4a$/, ".vtt")), `WEBVTT\n\n${turns.map(([t, text], k) => `${ts(t)} --> ${ts(t + 30)}\n<v ${SPEAKERS[k % SPEAKERS.length]}>${text}</v>`).join("\n\n")}\n`);
    }
    questions.push({ id: `${slug}-meeting`, group: "meeting", question: `What timeout did we agree for ${svc} ${thing} calls?`, relevant: audio, at: decisionAt });
  }
  return { folder, questions };
}

export interface MediaGroupScore {
  group: MediaGroup;
  questions: number;
  ndcg10: number;
  recall5: number;
  /** Text minus this group (nDCG@10). The Phase 4 exit test asks for 0.10 or less. */
  gap: number;
}

export interface MediaEvalReport {
  groups: MediaGroupScore[];
  /** Meeting questions whose top recording hit covers the second the answer was said. */
  momentHits: number;
  meetingQuestions: number;
  /** Citations of meeting hits that carry a time. */
  timedCitations: number;
  segments: { transcript: number; image: number; diagram: number };
  withinTenPoints: boolean;
  models: string;
}

/** Stand-in models read sidecar files; anything else gets real pictures and recordings. */
export function standInMedia(models: ModelSuite): boolean {
  return /fake|sidecar|subtitles/.test(`${models.vision.model} ${models.transcriber.model}`);
}

export async function evaluateMedia(store: KnowledgeStore, models: ModelSuite, opts: { services?: number; projectId?: string; files?: MediaFiles; dataDir?: string } = {}): Promise<MediaEvalReport> {
  const projectId = opts.projectId ?? "media";
  const files = opts.files ?? (standInMedia(models) ? "sidecar" : "real");
  const { folder, questions } = await seedMediaFolder(opts.services ?? 12, files);
  // Real workers only open files under their allowed roots (D-048), normally the data directory.
  const dataDir = opts.dataDir ? await mkdtemp(join(opts.dataDir, "eval-media-")) : await mkdtemp(join(tmpdir(), "kg-eval-media-data-"));
  await store.init();
  await store.upsertOrganization({ id: "eval-org", name: "Eval", createdAt: now() });
  await store.upsertProject({ id: projectId, organizationId: "eval-org", name: "Media eval", createdAt: now() });
  await store.upsertSource({ id: `${projectId}-folder`, projectId, kind: "folder", name: "Design folder", route: "local", root: { path: folder }, schedule: "manual", createdAt: now() });
  const media = new MediaExpander({ processor: models.media, transcriber: models.transcriber, vision: models.vision, dataDir, workDir: join(dataDir, "work"), readFrom: files === "real" ? "blob" : "original" });
  const sync = new SyncService({
    store, embedder: models.embedder, packs: packsFrom([]), converters: models.converters, mirrorsDir: join(dataDir, "mirrors"),
    secrets: { revealSecret: async () => "", updateSecret: async () => {} }, media,
  });
  await sync.syncSource(`${projectId}-folder`);
  const arts = await store.listArtifacts(projectId);
  const byArt = new Map(arts.map((a) => [a.id, a.externalId]));
  const ranker = new Ranker({ store, embedder: models.embedder, reranker: models.reranker, decisions: models.decisions });

  const per: Array<{ q: MediaQuestion; ndcg: number; recall5: number; moment?: boolean; timed?: boolean }> = [];
  for (const q of questions) {
    const pack = await ranker.ask(projectId, { question: q.question, budgetTokens: 2000 });
    const ranked = [...new Set(pack.items.map((it) => byArt.get(it.artifactId) ?? it.artifactId))];
    const rel = { [q.relevant]: 3 };
    const row: (typeof per)[number] = { q, ndcg: ndcgAt(ranked, rel, 10), recall5: recallAt(ranked, rel, 5) };
    if (q.group === "meeting") {
      const hit = pack.items.find((it) => byArt.get(it.artifactId) === q.relevant);
      row.moment = !!hit && hit.locator.timeStart !== undefined && hit.locator.timeStart <= q.at! && (hit.locator.timeEnd ?? hit.locator.timeStart) >= q.at! + 1;
      row.timed = !!hit && /\d+:\d\d/.test(hit.citation);
    }
    per.push(row);
  }
  const score = (g: MediaGroup) => per.filter((p) => p.q.group === g);
  const textNdcg = mean(score("text").map((p) => p.ndcg));
  const groups: MediaGroupScore[] = (["text", "diagram", "image", "meeting"] as MediaGroup[]).map((g) => {
    const rows = score(g);
    const ndcg10 = mean(rows.map((p) => p.ndcg));
    return { group: g, questions: rows.length, ndcg10, recall5: mean(rows.map((p) => p.recall5)), gap: textNdcg - ndcg10 };
  });
  const segs = await Promise.all(arts.map((a) => store.listSegmentsByArtifact(a.id)));
  const flat = segs.flat().filter((s) => s.status === "live");
  const meetings = per.filter((p) => p.q.group === "meeting");
  return {
    groups,
    momentHits: meetings.filter((p) => p.moment).length,
    meetingQuestions: meetings.length,
    timedCitations: meetings.filter((p) => p.timed).length,
    segments: {
      transcript: flat.filter((s) => s.modality === "transcript").length,
      image: flat.filter((s) => s.modality === "image").length,
      diagram: flat.filter((s) => s.kind === "diagram").length,
    },
    withinTenPoints: groups.every((g) => g.gap <= 0.1),
    models: `${models.embedder.model}, ${models.vision.model}, ${models.transcriber.model}`,
  };
}

export function formatMediaReport(r: MediaEvalReport): string {
  const lines = [
    `Media questions (Phase 4 exit check; models: ${r.models})`,
    `  group     questions  nDCG@10  recall@5  gap to text`,
    ...r.groups.map((g) => `  ${g.group.padEnd(9)} ${String(g.questions).padStart(9)}  ${g.ndcg10.toFixed(3).padStart(7)}  ${g.recall5.toFixed(3).padStart(8)}  ${g.group === "text" ? "-" : g.gap.toFixed(3)}`),
    `  meeting answers found at the right moment: ${r.momentHits}/${r.meetingQuestions}; citations with a time: ${r.timedCitations}/${r.meetingQuestions}`,
    `  segments: ${r.segments.transcript} transcript, ${r.segments.image} picture, ${r.segments.diagram} diagram`,
    `  within 10 points of text: ${r.withinTenPoints ? "yes" : "no"}${/fake|sidecar|subtitles/.test(r.models) ? " (stand-in models read sidecar files; the real check runs on the Mac)" : ""}`,
  ];
  return lines.join("\n");
}
