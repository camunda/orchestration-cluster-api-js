// Per-activation lease bookkeeping shared by every client surface (Promise, Effect,
// facade) and every worker. Kept in side tables, not on job objects, so frozen or sealed
// jobs are covered too.

/**
 * Marker set on an activated job once its timeout was changed (`modifyJobTimeout`): the
 * `deadline` from activation is then stale, so it is no longer passed to job commands and
 * an unfenced fail/error is not retried after an unknown outcome.
 * @internal
 */
export const JOB_DEADLINE_STALE: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobDeadlineStale'
);

// Stale-deadline bookkeeping lives in side tables, not on the job object: a frozen or
// sealed job cannot carry a marker property, and a missed marker would let an unfenced
// retry outlive a shortened lease.
const staleJobs = new WeakSet<object>();

/**
 * The current activation of each job key registered by a worker (see
 * {@link registerJobActivation}). A command for an activation that is no longer current
 * (the job was re-activated) must not be retried unfenced, and a timeout change seen by
 * the client for a job key invalidates the deadline of the activation current for it.
 */
const currentActivations = new Map<string, object>();
const activationKeys = new WeakMap<object, string>();

/** Mark a job's activation deadline as stale (its timeout was changed). @internal */
export function markJobDeadlineStale(job: unknown): void {
  if (job && typeof job === 'object') {
    staleJobs.add(job);
    try {
      (job as any)[JOB_DEADLINE_STALE] = true;
    } catch {
      /* frozen or sealed job object: the side table above still records it */
    }
  }
}

/** Is this activation's deadline stale, or the activation superseded? @internal */
export function isJobDeadlineStale(job: unknown): boolean {
  if (!job || typeof job !== 'object') return false;
  if (staleJobs.has(job) || (job as any)[JOB_DEADLINE_STALE] === true) return true;
  const key = activationKeys.get(job);
  return key !== undefined && currentActivations.get(key) !== job;
}

/**
 * Register `job` as the current activation of its job key. A previous activation of the
 * same key that is still registered becomes superseded: its unfenced retries stop.
 * @internal
 */
export function registerJobActivation(job: { jobKey?: unknown }): void {
  if (!job || typeof job !== 'object' || job.jobKey == null) return;
  // Idempotent: re-registering an older activation must not supersede a newer one.
  if (activationKeys.has(job)) return;
  const key = String(job.jobKey);
  activationKeys.set(job, key);
  currentActivations.set(key, job);
}

/**
 * Forget `job` as the current activation of its key, once its worker is done with it.
 * Its deadline counts as stale from then on (nothing tracks a timeout change any more).
 * @internal
 */
export function releaseJobActivation(job: object): void {
  const key = activationKeys.get(job);
  if (key === undefined) return;
  if (currentActivations.get(key) === job) currentActivations.delete(key);
  staleJobs.add(job);
}

/**
 * A client sent a timeout change for `jobKey` (any client surface: Promise, Effect,
 * facade). The deadline of that key's current activation no longer applies.
 * @internal
 */
export function noteJobTimeoutChanged(jobKey: unknown): void {
  if (jobKey == null) return;
  const job = currentActivations.get(String(jobKey));
  if (job) staleJobs.add(job);
}

/**
 * A client submitted a timeout-changing batch update: its filter can't be evaluated
 * client-side, so every current activation's deadline becomes stale.
 * @internal
 */
export function noteBatchTimeoutChanged(): void {
  for (const job of currentActivations.values()) staleJobs.add(job);
}

/**
 * Request interceptor: record every timeout change a client sends (`updateJob` /
 * `updateJobsBatchOperation` with a `changeset.timeout`), whichever surface issued it.
 * Marked before the request is sent, so an unknown outcome also invalidates the deadline.
 * @internal
 */
export function installJobTimeoutTracking(client: any): void {
  client?.interceptors?.request?.use?.((request: unknown, opts: any) => {
    try {
      const timeout = opts?.body?.changeset?.timeout;
      if (timeout != null) {
        const method = String(opts?.method ?? '').toUpperCase();
        if (opts?.url === '/jobs/{jobKey}' && method === 'PATCH') {
          noteJobTimeoutChanged(opts?.path?.jobKey);
        } else if (opts?.url === '/jobs/batch-update' && method === 'POST') {
          noteBatchTimeoutChanged();
        }
      }
    } catch {
      /* never let bookkeeping break a request */
    }
    return request;
  });
}
