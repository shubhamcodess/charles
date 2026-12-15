import type { Instant } from "./time.js";
import type { Job } from "./model.js";

/** How often a job left `running` by a dead process is tried again, and how long it waits between tries. */
export interface JobRetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

/**
 * True when nothing has been heard from the process running `job` since `staleBefore`. Jobs claimed
 * before heartbeats existed carry no `heartbeatAt`; their start time stands in for it.
 */
export function isStaleRunningJob(job: Job, staleBefore: Instant): boolean {
  if (job.state !== "running") return false;
  const lastSeen = job.heartbeatAt ?? job.startedAt;
  return !lastSeen || lastSeen < staleBefore;
}

/**
 * What a stale running job becomes when it is reclaimed (D-086). The dead process's claim counts as
 * an attempt, because the job itself may have killed it (a file that runs the worker out of memory),
 * so the job goes back in the queue only under the attempt limit and waits the same doubling backoff
 * as a failed media job (D-082). Past the limit it is failed. Both keep id and attempt count; the
 * claim token is dropped so the dead claim can no longer finish or heartbeat it.
 */
export function reclaimedJob(job: Job, policy: JobRetryPolicy, at: Instant): Job {
  const { claimId: _c, heartbeatAt: _h, notBefore: _n, ...rest } = job;
  const reason = `interrupted: no heartbeat since ${job.heartbeatAt ?? job.startedAt ?? "claim"} (process stopped)`;
  if (job.attempts >= policy.maxAttempts) {
    return { ...rest, state: "failed", finishedAt: at, error: `${reason}; gave up after ${job.attempts} attempts` };
  }
  const { startedAt: _s, finishedAt: _f, error: _e, ...queued } = rest;
  const wait = policy.backoffMs * 2 ** Math.max(0, job.attempts - 1);
  return {
    ...queued,
    state: "queued",
    notBefore: new Date(Date.parse(at) + wait).toISOString(),
    payload: { ...job.payload, lastError: reason },
  };
}

/** A queued job a person cancelled before any process claimed it. */
export function cancelledJob(job: Job, at: Instant): Job {
  const { notBefore: _n, ...rest } = job;
  return { ...rest, state: "cancelled", finishedAt: at };
}

/**
 * A failed or cancelled job a person asked to run again: queued as new, with a fresh attempt count so
 * the lease's attempt limit (D-086) starts over. The last error moves into the payload, like a
 * re-queued media job's (D-082), so it stays visible until the next run.
 */
export function retriedJob(job: Job): Job {
  const { claimId: _c, heartbeatAt: _h, notBefore: _n, startedAt: _s, finishedAt: _f, error, ...rest } = job;
  return { ...rest, state: "queued", attempts: 0, payload: { ...job.payload, ...(error ? { lastError: error } : {}) } };
}
