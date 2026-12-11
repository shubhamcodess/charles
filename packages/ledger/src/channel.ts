import { buildMoments, formatTime, momentText } from "@kg/pipeline";
import { basename, extname } from "node:path";
import { InputError, NotFoundError, newId, now, sha256, stableId, type Artifact, type Decision, type Instant, type Source, type Viewer } from "@kg/core";
import { VisibilityCheck } from "./access.js";
import type { DocumentConverter, Embedder, Transcriber } from "@kg/inference";
import type { KnowledgeStore } from "@kg/store";
import { convertFile, type CanonicalDocument, type DocumentBlock, type DocumentReference } from "@kg/connectors";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";
import type { Ledger } from "./ledger.js";

/**
 * The interview channel: developers and maintainers post notes, decisions, attachments, links and
 * recordings; the ledger posts its own questions; confirmed answers become decisions with their
 * author. Every entry is an artifact in the project's channel source, so it is searchable and cited
 * like anything else.
 */
export interface ChannelPost {
  author: string;
  text?: string;
  /** URLs of pages, tickets or PRs this entry is about. */
  links?: string[];
  /** Files on this machine to ingest with the entry (documents, exports). */
  attachments?: string[];
  /** A recording on this machine, transcribed locally. */
  audio?: string;
  /** Record the text as a decision (the author confirms it by posting). */
  decision?: boolean;
  scope?: string[];
  /** Answer to a channel question; set by `answer`. */
  answers?: string;
}

export interface PostResult {
  artifactId: string;
  segmentIds: string[];
  attachments: string[];
  linked: string[];
  decision?: Decision;
}

export type QuestionKind = "confirm-decision" | "supersession" | "gap";

export interface Question {
  id: string;
  kind: QuestionKind;
  text: string;
  /** Decision ids, or the code reference / entity id for a gap. */
  targets: string[];
  askedAt: Instant;
}

export interface ChannelDeps {
  store: KnowledgeStore;
  ledger: Ledger;
  embedder?: Embedder;
  transcriber?: Transcriber;
  converters?: DocumentConverter[];
  /** Folder for figures extracted from attachments. */
  workDir: string;
  clock?: () => Instant;
  /** A code symbol or entity needs this many linked artifacts before a missing decision is a gap. */
  gapMinArtifacts?: number;
}

const YES = /^\s*(yes|y|yeah|yep|correct|confirmed?|still (true|valid|in force)|agreed?|true|it does)\b/i;
const NO = /^\s*(no|n|nope|incorrect|wrong|false|not any ?more|no longer|reject(ed)?|it doesn'?t)\b/i;
const SKIP = /^\s*(skip|don'?t know|not sure|n\/a|pass)\b/i;

export class Channel {
  constructor(private readonly d: ChannelDeps) {}

  private now(): Instant {
    return this.d.clock?.() ?? now();
  }

  /** The project's channel source, created on first use. */
  async source(projectId: string): Promise<Source> {
    const id = stableId("src", projectId, "channel");
    const existing = await this.d.store.getSource(id);
    if (existing) return existing;
    const s: Source = { id, projectId, kind: "channel", name: "Interview channel", route: "local", root: {}, schedule: "manual", createdAt: this.now() };
    await this.d.store.upsertSource(s);
    return s;
  }

  async post(projectId: string, p: ChannelPost): Promise<PostResult> {
    if (!p.author?.trim()) throw new InputError("every channel entry needs an author");
    if (!p.text?.trim() && !p.audio && !p.attachments?.length && !p.links?.length) throw new InputError("nothing to post");
    const { store } = this.d;
    const source = await this.source(projectId);
    const ingestor = new Ingestor(store, this.d.clock ? { clock: this.d.clock } : {});
    const run = await IngestRun.open(store, projectId);
    const at = this.now();
    const result: PostResult = { artifactId: "", segmentIds: [], attachments: [], linked: [] };

    // Attachments are ingested as their own documents in the channel source.
    const refs: DocumentReference[] = [];
    for (const path of p.attachments ?? []) {
      const conv = await convertFile(path, this.d.converters ?? [], this.d.workDir);
      if (!conv) throw new InputError(`cannot read ${basename(path)}: no converter for ${extname(path) || "this file"}`);
      const externalId = `file:${sha256(`${path}\u0000${JSON.stringify(conv.blocks)}`).slice(0, 24)}`;
      const r = await ingestor.ingest(run, source, { externalId, kind: "document", title: conv.title ?? basename(path), authors: [p.author], createdAt: at, updatedAt: at, blocks: conv.blocks, metadata: { attachedBy: p.author, fileName: basename(path) } });
      result.attachments.push(r.artifactId);
      refs.push({ type: "artifact", externalId });
    }

    const blocks: DocumentBlock[] = [];
    if (p.text?.trim()) blocks.push({ headingPath: [], text: p.text.trim(), author: p.author, at });
    let kind: CanonicalDocument["kind"] = p.decision ? "decision-record" : "message";
    if (p.audio) {
      if (!this.d.transcriber) throw new InputError("no transcriber configured for recordings");
      const pieces = await this.d.transcriber.transcribe(p.audio, { diarize: true });
      // The same 30 to 90 second moments as meeting recordings, so answers cite a point in the talk.
      for (const mo of buildMoments(pieces)) {
        const start = mo[0]!.start;
        const end = mo[mo.length - 1]!.end;
        blocks.push({ headingPath: ["Recording", `${formatTime(start)}-${formatTime(end)}`], text: momentText(mo), modality: "transcript", standalone: true, author: p.author, at, locator: { timeStart: start, timeEnd: end } });
      }
      if (!p.text?.trim()) kind = "audio";
    }
    for (const url of p.links ?? []) {
      refs.push({ type: "url", url });
      for (const key of url.match(/\/browse\/([A-Z][A-Z0-9]+-\d+)/)?.slice(1) ?? []) refs.push({ type: "ticket", key });
    }
    if (!blocks.length) blocks.push({ headingPath: [], text: [...(p.links ?? []), ...result.attachments.map(() => "(attachment)")].join("\n"), author: p.author, at });

    const externalId = p.answers ? `answer:${p.answers}` : `msg:${newId("m")}`;
    const title = p.answers ? `Answer from ${p.author}` : p.decision ? `Decision recorded by ${p.author}` : kind === "audio" ? `Recording from ${p.author}` : `Note from ${p.author}`;
    const r = await ingestor.ingest(run, source, {
      externalId, kind, title, authors: [p.author], createdAt: at, updatedAt: at, blocks, references: refs,
      ...(p.audio ? { metadata: { recording: basename(p.audio) } } : {}),
      ...(p.answers ? { metadata: { answers: p.answers } } : {}),
    });
    result.artifactId = r.artifactId;
    result.segmentIds = [...r.added, ...r.kept];
    result.linked = await this.linkUrls(projectId, r.artifactId, p.links ?? []);
    if (this.d.embedder) await embedPending(store, this.d.embedder, projectId);
    if (p.decision && p.text?.trim()) {
      const landed = await this.d.ledger.record(projectId, { statement: p.text.trim(), author: p.author, evidence: result.segmentIds, ...(p.scope ? { scope: p.scope } : {}) });
      result.decision = landed.decision;
    }
    return result;
  }

  /** Open questions: low-confidence decisions, supersessions that need a person, and gaps. */
  async questions(projectId: string, limit = 20, viewer?: Viewer): Promise<Question[]> {
    const { store, ledger } = this.d;
    // Central mode: a question quoting a decision found in content the viewer may not read is not shown.
    const vis = new VisibilityCheck(store, viewer);
    const visible = async (...ds: Decision[]) => (await Promise.all(ds.map((d) => vis.decision(d)))).every(Boolean);
    const out: Question[] = [];
    const answered = async (id: string) => !!(await store.findArtifact(projectId, (await this.source(projectId)).id, `answer:${id}`));

    for (const d of await store.listDecisions(projectId, { status: ["proposed"] })) {
      const id = stableId("q", d.id, "confirm");
      if ((await answered(id)) || !(await visible(d))) continue;
      const where = await this.describeEvidence(d);
      out.push({ id, kind: "confirm-decision", text: `${where} says: "${d.statement}". Is this still in force?`, targets: [d.id], askedAt: d.recordedAt });
    }
    for (const { newer, older } of await ledger.pendingSupersessions(projectId)) {
      const id = stableId("q", newer.id, older.id, "supersede");
      if ((await answered(id)) || !(await visible(newer, older))) continue;
      out.push({ id, kind: "supersession", text: `On ${day(older.decidedAt)}: "${older.statement}". On ${day(newer.decidedAt)}: "${newer.statement}". Does the later one replace the earlier one?`, targets: [newer.id, older.id], askedAt: newer.recordedAt });
    }
    out.push(...(await this.gaps(projectId, answered)));
    return out.sort((a, b) => b.askedAt.localeCompare(a.askedAt)).slice(0, limit);
  }

  /**
   * Answer a question. The answer is kept as a channel entry with its author. Yes/no settles a
   * confirmation or a supersession; for a gap, the text becomes a decision on that scope.
   */
  async answer(projectId: string, questionId: string, author: string, text: string, viewer?: Viewer): Promise<{ question: Question; outcome: string; decision?: Decision }> {
    const q = (await this.questions(projectId, 1000, viewer)).find((x) => x.id === questionId);
    if (!q) throw new NotFoundError("open question", questionId);
    const yes = YES.test(text);
    const no = !yes && NO.test(text);
    const skip = SKIP.test(text);
    if ((q.kind !== "gap" && !yes && !no && !skip) || (q.kind === "gap" && !skip && text.trim().length < 8)) {
      throw new InputError(q.kind === "gap" ? "answer with the decision in a sentence, or 'skip'" : "answer yes, no or skip");
    }
    await this.post(projectId, { author, text: `Q: ${q.text}\nA: ${text.trim()}`, answers: q.id });
    if (skip) return { question: q, outcome: "skipped" };
    if (q.kind === "confirm-decision") {
      const r = await this.d.ledger.confirm(q.targets[0]!, yes, author);
      return { question: q, outcome: yes ? "accepted" : "rejected", ...(r ? { decision: r.decision } : {}) };
    }
    if (q.kind === "supersession") {
      const [newer, older] = q.targets as [string, string];
      if (yes) await this.d.ledger.supersede(newer, older, "human");
      else await this.d.ledger.rejectSupersession(newer, older);
      return { question: q, outcome: yes ? "superseded" : "kept both" };
    }
    const scope = q.targets.map((t) => t.split("|")[1]!).filter(Boolean);
    const segs = (await this.d.store.listSegmentsByArtifact((await this.d.store.findArtifact(projectId, (await this.source(projectId)).id, `answer:${q.id}`))!.id, false)).map((s) => s.id);
    const landed = await this.d.ledger.record(projectId, { statement: text.trim(), author, scope, evidence: segs });
    return { question: q, outcome: "recorded", decision: landed.decision };
  }

  /** Code symbols and entities that many artifacts talk about but no accepted decision covers. */
  private async gaps(projectId: string, answered: (id: string) => Promise<boolean>): Promise<Question[]> {
    const { store } = this.d;
    const min = this.d.gapMinArtifacts ?? 3;
    const decided = new Set<string>();
    for (const d of await store.listDecisions(projectId, { status: ["accepted"] })) {
      for (const s of d.scope) decided.add(s.toLowerCase());
      for (const l of await store.linksFrom([d.id], ["AFFECTS"])) decided.add(l.to);
    }
    const refs = (await store.listCodeRefs(projectId)).filter((r) => r.exists && (r.kind === "class" || r.kind === "service" || r.kind === "endpoint" || r.kind === "topic"));
    const out: Question[] = [];
    for (const r of refs) {
      const name = r.fqn.split(".").pop() ?? r.fqn;
      if (decided.has(r.id) || decided.has(name.toLowerCase())) continue;
      const links = await store.linksTo([r.id], ["MENTIONS", "CHANGES", "REVIEWS"]);
      const segs = await store.getSegments(links.map((l) => l.from).filter((x) => x.startsWith("seg_")));
      const artifacts = new Set(segs.map((s) => s.artifactId));
      if (artifacts.size < min) continue;
      const id = stableId("q", r.id, "gap");
      if (await answered(id)) continue;
      out.push({ id, kind: "gap", text: `${name} comes up in ${artifacts.size} documents, tickets or commits, but no decision about it is recorded. What was decided about how ${name} works, and why?`, targets: [`${r.id}|${name}`], askedAt: this.now() });
      if (out.length >= 10) break;
    }
    return out;
  }

  private async describeEvidence(d: Decision): Promise<string> {
    const seg = (await this.d.store.getSegments(d.evidence.slice(0, 1)))[0];
    const a: Artifact | undefined = seg ? await this.d.store.getArtifact(seg.artifactId) : undefined;
    return a ? `${a.title} (${day(a.updatedAt ?? a.recordedAt)})` : "A source";
  }

  /** Links to pages, tickets or PRs already ingested become LINKS_TO edges from the entry. */
  private async linkUrls(projectId: string, from: string, urls: string[]): Promise<string[]> {
    if (!urls.length) return [];
    const norm = (u: string) => u.replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
    const want = new Set(urls.map(norm));
    const hits = (await this.d.store.listArtifacts(projectId)).filter((a) => a.url && want.has(norm(a.url)) && a.id !== from);
    const at = this.now();
    await this.d.store.upsertLinks(hits.map((a) => ({ id: stableId("lnk", projectId, "LINKS_TO", from, a.id), projectId, type: "LINKS_TO" as const, from, to: a.id, method: "manual" as const, confidence: 1, createdAt: at, evidence: a.url! })));
    return hits.map((a) => a.id);
  }
}

function day(t: Instant): string {
  return t.slice(0, 10);
}
