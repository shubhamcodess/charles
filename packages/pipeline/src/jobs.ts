import { newId, now, type Job, type JobKind, type Source } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";

export const PRIORITY = { interactive: 0, scheduled: 50, backfill: 100 } as const;

/** Kinds that load a large model or run long media work; only one runs at a time on a laptop. */
export const HEAVY_KINDS = new Set<JobKind>(["media", "extract-decisions", "reembed", "verify"]);

export type JobHandler = (job: Job, signal: AbortSignal) => Promise<void>;

export interface JobRunnerOptions {
  /** Light jobs that may run side by side. Heavy jobs are limited to one regardless. */
  concurrency?: number;
  pollMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/**
 * Pulls queued jobs from the store, lowest priority number first, and runs them through handlers.
 * The governor: at most one heavy job at a time, so a transcription never competes with an
 * embedding model for unified memory, and interactive work jumps the queue.
 */
export class JobRunner {
  private readonly handlers = new Map<JobKind, JobHandler>();
  private readonly running = new Map<string, { job: Job; abort: AbortController; done: Promise<void> }>();
  private heavyRunning = 0;
  private timer?: NodeJS.Timeout;
  private stopped = true;

  constructor(
    private readonly store: KnowledgeStore,
    private readonly opts: JobRunnerOptions = {},
  ) {}

  on(kind: JobKind, handler: JobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }

  async enqueue(projectId: string, kind: JobKind, payload: Record<string, unknown>, priority: number = PRIORITY.scheduled): Promise<Job> {
    const job: Job = { id: newId("job"), projectId, kind, priority, heavy: HEAVY_KINDS.has(kind), state: "queued", payload, createdAt: now(), attempts: 0 };
    await this.store.enqueueJob(job);
    return job;
  }

  /** Queue a sync unless one for this source is already queued or running. */
  async enqueueSync(source: Source, priority: number = PRIORITY.scheduled, full = false): Promise<Job | undefined> {
    const open = await this.store.listJobs(source.projectId, ["queued", "running"]);
    if (open.some((j) => j.kind === "sync-source" && j.payload["sourceId"] === source.id)) return undefined;
    return this.enqueue(source.projectId, "sync-source", { sourceId: source.id, full }, priority);
  }

  /** Claim and start as many jobs as the governor allows. Returns the number started. */
  async tick(): Promise<number> {
    const max = this.opts.concurrency ?? 2;
    let started = 0;
    while (this.running.size < max) {
      const job = await this.store.claimJob({ heavyAllowed: this.heavyRunning === 0, kinds: [...this.handlers.keys()] });
      if (!job) break;
      this.start(job);
      started++;
    }
    return started;
  }

  private start(job: Job): void {
    const handler = this.handlers.get(job.kind)!;
    const abort = new AbortController();
    if (job.heavy) this.heavyRunning++;
    const done = (async () => {
      try {
        await handler(job, abort.signal);
        await this.store.finishJob(job.id, abort.signal.aborted ? "cancelled" : "done");
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await this.store.finishJob(job.id, abort.signal.aborted ? "cancelled" : "failed", msg.slice(0, 500));
        this.opts.log?.("job failed", { id: job.id, kind: job.kind, error: msg });
      } finally {
        if (job.heavy) this.heavyRunning--;
        this.running.delete(job.id);
        if (!this.stopped) void this.tick();
      }
    })();
    this.running.set(job.id, { job, abort, done });
  }

  cancel(jobId: string): boolean {
    const r = this.running.get(jobId);
    r?.abort.abort();
    return !!r;
  }

  /** Wait until nothing is running and nothing claimable is queued. */
  async drain(): Promise<void> {
    for (;;) {
      await this.tick();
      if (this.running.size === 0) return;
      await Promise.race([...this.running.values()].map((r) => r.done));
    }
  }

  startPolling(): void {
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      await this.tick().catch((e) => this.opts.log?.("tick failed", { error: String(e) }));
      this.timer = setTimeout(loop, this.opts.pollMs ?? 2000);
    };
    void loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const r of this.running.values()) r.abort.abort();
    await Promise.allSettled([...this.running.values()].map((r) => r.done));
  }

  get activeJobs(): Job[] {
    return [...this.running.values()].map((r) => r.job);
  }
}

/** Interval of a schedule string in ms, or undefined for "manual". Accepts hourly, daily, "every 15m", "every 6h". */
export function scheduleInterval(schedule: string): number | undefined {
  const s = schedule.trim().toLowerCase();
  if (!s || s === "manual") return undefined;
  if (s === "hourly") return 3_600_000;
  if (s === "daily") return 86_400_000;
  const m = /^every\s+(\d+)\s*([mhd])$/.exec(s);
  if (!m) throw new Error(`unknown schedule "${schedule}"; use manual, hourly, daily or "every 30m"`);
  const n = Number(m[1]);
  return n * (m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000);
}

/** Sources whose schedule says a sync is due at `at`. A source never synced is due straight away. */
export async function dueSources(store: KnowledgeStore, at: Date = new Date()): Promise<Source[]> {
  const due: Source[] = [];
  for (const p of await store.listProjects()) {
    for (const s of await store.listSources(p.id)) {
      const every = scheduleInterval(s.schedule);
      if (every === undefined) continue;
      if (!s.lastSyncAt || at.getTime() - Date.parse(s.lastSyncAt) >= every) due.push(s);
    }
  }
  return due;
}
