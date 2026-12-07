// Failure options a job handler can carry on a thrown error (issue #856).
//
// Deliberately free of imports with runtime effects: the worker-thread entry loads this
// module too.
import type { JobCompletionRequest, JobFailRequest } from '../gen/types.gen';

/**
 * Options for failing a job, derived from the spec's `JobFailRequest`: every field except
 * `jobLeaseToken`, which the worker injects. A field added to the spec is accepted here
 * without a change to the SDK.
 */
export type JobFailureOptions = Omit<JobFailRequest, 'errorMessage' | 'jobLeaseToken'>;

/**
 * Extra fields for `job.complete()`, derived from the spec's `JobCompletionRequest`: every
 * field except `variables` and `result` (the positional arguments) and `jobLeaseToken`,
 * which the worker injects. For example `businessId`.
 */
export type JobCompletionOptions = Omit<
  JobCompletionRequest,
  'variables' | 'result' | 'jobLeaseToken'
>;

const JOB_FAILURE_BRAND: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/JobFailureError'
);

/**
 * Throw this from a job handler to fail the job with specific options — `retries`,
 * `retryBackOff`, `variables` — instead of the default automatic failure (error message
 * and `retries - 1`). Works with `JobWorker` and `ThreadedJobWorker`.
 *
 * @example
 * ```ts
 * throw new JobFailureError('Service unavailable', { retryBackOff: 5_000, variables: { lastError: 'unavailable' } });
 * ```
 */
export class JobFailureError extends Error {
  /** The failure options sent with the failJob command. */
  readonly options: JobFailureOptions;
  constructor(message: string, options: JobFailureOptions = {}) {
    super(message);
    this.name = 'JobFailureError';
    (this as any)[JOB_FAILURE_BRAND] = true;
    this.options = { ...options };
  }
}

/**
 * The failure options a thrown error carries, as a plain object (safe to post across a
 * worker-thread boundary), or undefined if it is not a {@link JobFailureError}. Recognised
 * by brand, so an instance from another copy of this module (a worker thread) also counts.
 * @internal
 */
export function jobFailureOptionsOf(e: unknown): JobFailureOptions | undefined {
  if (!e || typeof e !== 'object' || (e as any)[JOB_FAILURE_BRAND] !== true) return undefined;
  const o = (e as any).options;
  if (!o || typeof o !== 'object') return {};
  const { errorMessage: _m, jobLeaseToken: _t, ...rest } = o as Record<string, unknown>;
  return rest as JobFailureOptions;
}

/** Re-attach failure options to an error rebuilt on the main thread. @internal */
export function withJobFailureOptions<E extends object>(err: E, options: unknown): E {
  if (options && typeof options === 'object') {
    (err as any)[JOB_FAILURE_BRAND] = true;
    (err as any).options = options;
  }
  return err;
}

/**
 * The automatic failJob body after a handler error: the error's failure options, if any,
 * with the default `retries - 1` when it sets no `retries`. Only `jobKey` and
 * `jobLeaseToken` (the runtime's own fields) are injected.
 * @internal
 */
export function autoFailBody(
  raw: { jobKey: any; retries?: unknown; jobLeaseToken?: any },
  errorMessage: string,
  options?: JobFailureOptions
) {
  const retries = raw.retries;
  return {
    ...(options ?? {}),
    jobKey: raw.jobKey,
    errorMessage,
    retries:
      typeof options?.retries === 'number'
        ? options.retries
        : typeof retries === 'number'
          ? Math.max(0, retries - 1)
          : 0,
    // Fence the failure against a superseded activation when leased.
    ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
  };
}
