import { newId, now, type Job, type JobKind, type JobRetryPolicy, type Source } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import { SourceCooldown } from "@kg/connectors";

export const PRIORITY = { interactive: 0, scheduled: 50, backfill: 100 } as const;

/** Kinds that load a large model or run long media work; only one runs at a time on a laptop. */
export const HEAVY_KINDS = new Set<JobKind>(["media", "reembed", "verify"]);

export type JobHandler = (job: Job, signal: AbortSignal) => Promise<void>;

/**
 * Leases on running jobs (D-086). A runner renews its jobs every `heartbeatMs`; a running job not
 * renewed for `leaseMs` belongs to a dead process and is reclaimed under `retry`, the same attempt
 * limit and backoff as a failed media job (D-082).
 */
export interface JobLeasePolicy {
  heartbeatMs: number;
  leaseMs: number;
  retry: JobRetryPolicy;
}

export const JOB_LEASE: JobLeasePolicy = { heartbeatMs: 30_000, leaseMs: 3 * 60_000, retry: { maxAttempts: 3, backoffMs: 5 * 60_000 } };

export interface JobRunnerOptions {
  /** Light jobs that may run side by side. Heavy jobs are limited to one regardless. */
  concurrency?: number;
  pollMs?: number;
  lease?: Partial<JobLeasePolicy>;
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
  private heartbeat?: NodeJS.Timeout;
  private lastReclaim = 0;
  private stopped = true;
  private readonly lease: JobLeasePolicy;

  constructor(
    private readonly store: KnowledgeStore,
    private readonly opts: JobRunnerOptions = {},
  ) {
    this.lease = { ...JOB_LEASE, ...opts.lease, retry: { ...JOB_LEASE.retry, ...opts.lease?.retry } };
  }

  on(kind: JobKind, handler: JobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }

  async enqueue(projectId: string, kind: JobKind, payload: Record<string, unknown>, priority: number = PRIORITY.scheduled): Promise<Job> {
    const job: Job = { id: newId("job"), projectId, kind, priority, heavy: HEAVY_KINDS.has(kind), state: "queued", payload, createdAt: now(), attempts: 0 };
    await this.store.enqueueJob(job);
    return job;
  }

  /** A stronger manual request must wait for, not be swallowed by, a scheduled delta. */
  async enqueueSync(source: Source, priority: number = PRIORITY.scheduled, full = false, scheduled = false): Promise<Job | undefined> {
    const open = await this.store.listJobs(source.projectId, ["queued", "running"]);
    const pending = open.filter(job => job.kind === "sync-source" && job.payload["sourceId"] === source.id);
    if (pending.some(job => (scheduled || !job.payload.scheduled) && (!full || job.payload.full))) return undefined;
    const prior = pending.find(job => !job.payload.scheduled) ?? pending[0];
    return this.enqueue(source.projectId, "sync-source", { sourceId: source.id, full, ...(scheduled ? { scheduled } : {}),
      ...(prior ? { afterJobId: prior.id } : {}) }, priority);
  }

  /**
   * Take back running jobs whose process stopped renewing them (killed, crashed, laptop shut) so
   * they cannot block the queue or a source's syncs forever. Jobs a live process still renews are
   * never touched, so several runners on one store are safe. Returns the jobs as written.
   */
  async reclaimStale(at: Date = new Date()): Promise<Job[]> {
    this.lastReclaim = at.getTime();
    const staleBefore = new Date(at.getTime() - this.lease.leaseMs).toISOString();
    const jobs = await this.store.reclaimStaleJobs({ staleBefore, policy: this.lease.retry, at: at.toISOString() });
    for (const j of jobs) this.opts.log?.(j.state === "queued" ? "job reclaimed" : "job given up", { id: j.id, kind: j.kind, attempts: j.attempts, ...(j.notBefore ? { notBefore: j.notBefore } : {}) });
    return jobs;
  }

  /** Renew the lease of every job this runner holds; abort any whose claim another process took. */
  async renewLeases(at: Date = new Date()): Promise<void> {
    const claims = [...this.running.values()].flatMap((r) => (r.job.claimId ? [{ id: r.job.id, claimId: r.job.claimId }] : []));
    if (!claims.length) return;
    const held = new Set(await this.store.heartbeatJobs(claims, at.toISOString()));
    for (const c of claims) {
      if (held.has(c.id)) continue;
      this.opts.log?.("job lease lost", { id: c.id });
      this.running.get(c.id)?.abort.abort();
    }
  }

  /** Claim and start as many jobs as the governor allows. Returns the number started. */
  async tick(): Promise<number> {
    const max = this.opts.concurrency ?? 2;
    if (Date.now() - this.lastReclaim >= this.lease.heartbeatMs) await this.reclaimStale();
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
        await this.store.finishJob(job.id, abort.signal.aborted ? "cancelled" : "done", undefined, job.claimId);
      } catch (e) {
        if (e instanceof SourceCooldown && job.kind === "sync-source" && job.claimId && !abort.signal.aborted) {
          await this.store.deferJob(job.id, job.claimId, e.notBefore);
          return;
        }
        const msg = e instanceof Error ? e.message : String(e);
        // A claim that was reclaimed changes nothing here: the job already belongs to someone else.
        await this.store.finishJob(job.id, abort.signal.aborted ? "cancelled" : "failed", msg.slice(0, 500), job.claimId).catch(() => false);
        this.opts.log?.("job failed", { id: job.id, kind: job.kind, error: msg });
      } finally {
        if (job.heavy) this.heavyRunning--;
        this.running.delete(job.id);
        if (this.running.size === 0) this.stopHeartbeat();
        if (!this.stopped) void this.tick();
      }
    })();
    this.running.set(job.id, { job, abort, done });
    this.startHeartbeat();
  }

  private startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      void this.renewLeases().catch((e) => this.opts.log?.("heartbeat failed", { error: String(e) }));
    }, this.lease.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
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
    this.stopHeartbeat();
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
