import type { CamundaClient } from '../gen/CamundaClient';
import type { ActivateJobsResponses, JobResult, ThrowJobErrorData } from '../gen/types.gen';
import type { HandlerClock } from './clock';
import { JobActionReceipt } from './jobWorker';
import {
  JOB_DEADLINE_STALE_PROBE,
  type JobCommandRetryConfig,
  type OperationOptions,
} from './retry';
import { isProvablyUnsent } from './sendTracking';

/**
 * Key under which a job worker attaches its per-worker `jobCommandRetry` option to an
 * activated job, so the job's own action methods apply it.
 * @internal
 */
export const JOB_COMMAND_RETRY_OVERRIDE: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobCommandRetry'
);

/**
 * Marker set on an activated job once its timeout was changed (`modifyJobTimeout`): the
 * `deadline` from activation is then stale, so it is no longer passed to job commands and
 * an unfenced fail/error is not retried after an unknown outcome.
 * @internal
 */
export const JOB_DEADLINE_STALE: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobDeadlineStale'
);

/** Mark a job's activation deadline as stale (its timeout was changed). @internal */
export function markJobDeadlineStale(job: unknown): void {
  if (job && typeof job === 'object') {
    try {
      (job as any)[JOB_DEADLINE_STALE] = true;
    } catch {
      /* frozen job object */
    }
  }
}

/**
 * Per-call options for a job command on an activated job: the job's lease `deadline`
 * (for `within-lease` retries) and the worker's `jobCommandRetry` override, if any.
 * @internal
 */
export function jobCommandCallOptions(
  job: {
    deadline?: unknown;
    [JOB_COMMAND_RETRY_OVERRIDE]?: Partial<JobCommandRetryConfig>;
    [JOB_DEADLINE_STALE]?: boolean;
  },
  override?: Partial<JobCommandRetryConfig>
): OperationOptions {
  const d = job?.[JOB_DEADLINE_STALE] ? undefined : job?.deadline;
  return {
    jobCommandRetry: {
      ...(job?.[JOB_COMMAND_RETRY_OVERRIDE] ?? {}),
      ...(override ?? {}),
      ...(typeof d === 'number' || typeof d === 'string' ? { deadline: d } : {}),
      // Live: a timeout change while this command backs off stops its within-lease retries.
      [JOB_DEADLINE_STALE_PROBE]: () => !!job?.[JOB_DEADLINE_STALE],
    } as OperationOptions['jobCommandRetry'],
  };
}

type ActivatedJobResult = ActivateJobsResponses[200]['jobs'][number];
type JobErrorRequest = ThrowJobErrorData['body'];

/** Convenience action methods spliced onto an activated job. */
export interface EnrichedActivatedJobActions {
  complete(variables?: { [k: string]: any }, result?: JobResult): Promise<JobActionReceipt>;
  fail(body: any): Promise<JobActionReceipt>;
  error(error: JobErrorRequest): Promise<JobActionReceipt>;
  cancelWorkflow(): Promise<JobActionReceipt>;
  ignore(): Promise<JobActionReceipt>;
  /**
   * Extend the timeout for the job by setting a new timeout
   */
  modifyJobTimeout: ({ newTimeoutMs }: { newTimeoutMs: number }) => Promise<void>;
  modifyRetries: ({ retries }: { retries: number }) => Promise<void>;
  log: ReturnType<CamundaClient['logger']>;
  /**
   * The clock this worker's client resolves time through. Reading and waiting through it
   * means a test that pins the client's clock also drives the handler.
   */
  clock: HandlerClock;
  /** Set true once any acknowledgement method is invoked. */
  acknowledged?: boolean;
}

/**
 * Enriched job type with convenience methods.
 *
 * A back-compatible **interface** so downstream consumers can declaration-merge
 * or `extends` it exactly as they could before the dependent-presence typing
 * work landed (restoring the pre-#513 public surface — turning it into a generic
 * type alias was a breaking change for those consumers). It resolves to the base
 * `ActivatedJobResult` shape plus the action methods.
 *
 * The marker-driven dependent-presence projections (see
 * `hooks/post/710-derive-present-when.ts`) narrow individual response properties
 * via the generic {@link EnrichedActivatedJobOf} companion instead of
 * re-parameterising this interface — an interface cannot intersect an arbitrary
 * type parameter, and keeping this name non-generic preserves back-compat.
 */
export interface EnrichedActivatedJob extends EnrichedActivatedJobActions {}
export interface EnrichedActivatedJob extends ActivatedJobResult {}

/**
 * Generic projection of an enriched job over its underlying activated-job shape
 * `J`, used by the marker-driven dependent-presence overloads to narrow
 * individual response properties — e.g. `jobLeaseToken` becomes non-null when a job
 * was activated with `withLease: true`, or an optional nullable field
 * (`{ jobLeaseToken?: null }`) when it was not. The absent projection re-types the
 * property as optional-and-null rather than removing it, so it is not assignable
 * to the base non-nullable narrowing; `J` is therefore left unconstrained rather
 * than bounded by `ActivatedJobResult`.
 *
 * The overlay is `Omit<EnrichedActivatedJob, keyof ActivatedJobResult>` — the
 * non-base portion of {@link EnrichedActivatedJob} — rather than
 * `EnrichedActivatedJobActions` directly. This preserves the declaration-merge
 * compatibility promise for *narrowed* jobs too: any field a consumer merges onto
 * the public `EnrichedActivatedJob` interface (e.g. `interface EnrichedActivatedJob
 * { myFlag: boolean }`) is carried onto `activateJobs({ withLease: true })` results
 * as well, instead of silently disappearing from the narrowed overload while
 * remaining on the base one. Defaults to the base `ActivatedJobResult`, so
 * `EnrichedActivatedJobOf` with no argument equals {@link EnrichedActivatedJob}.
 */
export type EnrichedActivatedJobOf<J = ActivatedJobResult> = J &
  Omit<EnrichedActivatedJob, keyof ActivatedJobResult>;

export interface JobFailureConfiguration {
  errorMessage: string;
  /**
   * If not specified, the library will decrement the "current remaining retries" count by one
   */
  retries?: number;
  /**
   * Optional backoff for subsequent retries, in milliseconds. If not specified, it is zero.
   */
  retryBackOff?: number;
  /**
   * Optional variable update for the job
   */
  variables?: { [key: string]: any };
}

/** A terminal job action sent for an activation (by the handler or automatically). */
export type TerminalJobCommand = 'complete' | 'fail' | 'error' | 'cancelWorkflow';

/**
 * Per-activation terminal-action ledger. Terminal actions (complete / fail / throwError /
 * cancelWorkflow, and the worker's automatic failJob) are serialized per activation: each
 * waits for the previous one to settle, and the first one that may have been applied wins
 * — every later one is skipped. `attempts` records every command that may have reached the
 * broker (in flight, applied, rejected with a response, or outcome unknown); an attempt is
 * removed only when it provably never left the client.
 */
interface TerminalLedger {
  attempts: Array<{ command: TerminalJobCommand }>;
  /** Settles when every terminal action issued so far has settled. Never rejects. */
  tail: Promise<void>;
  /** A terminal action that may have been applied (sent OK, outcome unknown, job gone). */
  winner?: TerminalJobCommand;
}

const terminalLedgers = new WeakMap<object, TerminalLedger>();

function ledgerOf(job: object): TerminalLedger {
  let l = terminalLedgers.get(job);
  if (!l) {
    l = { attempts: [], tail: Promise.resolve() };
    terminalLedgers.set(job, l);
  }
  return l;
}

/** The terminal command already sent for this activation, if any (outcome known or not). */
export function terminalCommandSent(job: object): TerminalJobCommand | undefined {
  return terminalLedgers.get(job)?.attempts[0]?.command;
}

/**
 * True once the handler (or the worker) issued any terminal action for this activation,
 * whether or not it has been sent or settled yet. Synchronous: the ledger is created when
 * the action is issued, before it is queued.
 */
export function terminalActionIssued(job: object): boolean {
  return terminalLedgers.has(job);
}

/** Resolves once every terminal action issued for this activation so far has settled. */
export function terminalActionsSettled(job: object): Promise<void> {
  return terminalLedgers.get(job)?.tail ?? Promise.resolve();
}

/** True when a failed terminal action may have been applied, so no later one may follow. */
function mayHaveApplied(e: unknown): boolean {
  const err = e && typeof e === 'object' ? (e as any) : undefined;
  if (err?.status === 404) return true; // the job is gone: nothing left to act on
  if (err?.outcomeUnknown === true) return true;
  if (typeof err?.status === 'number') return false; // definitively rejected
  return !isProvablyUnsent(e);
}

/**
 * Run a terminal action for this activation, serialized behind any earlier one. When an
 * earlier action may have been applied, `send` is not called and `undefined` is returned
 * (`'skipped'`); otherwise the action is recorded in the ledger and sent.
 */
export function runTerminalAction(
  job: object,
  command: TerminalJobCommand,
  send: () => Promise<unknown>,
  opts?: { skipIfAttempted?: boolean }
): Promise<'sent' | 'skipped'> {
  const ledger = ledgerOf(job);
  const run = ledger.tail.then(async (): Promise<'sent' | 'skipped'> => {
    if (ledger.winner) return 'skipped';
    // The worker's automatic failJob is re-checked when dequeued: a command queued after it
    // was decided on (and rejected with a response) was sent, so no failJob may follow it.
    if (opts?.skipIfAttempted && ledger.attempts.length > 0) return 'skipped';
    const attempt = { command };
    ledger.attempts.push(attempt);
    try {
      await send();
    } catch (e) {
      if (isProvablyUnsent(e)) {
        const i = ledger.attempts.indexOf(attempt);
        if (i >= 0) ledger.attempts.splice(i, 1);
      }
      if (mayHaveApplied(e)) ledger.winner = command;
      throw e;
    }
    ledger.winner = command;
    return 'sent';
  });
  ledger.tail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** Create an enriched job object with action methods (no worker bookkeeping). */
export function enrichActivatedJob(
  raw: ActivatedJobResult,
  client: CamundaClient,
  log: ReturnType<CamundaClient['logger']>,
  clock: HandlerClock = client.clock
): EnrichedActivatedJob {
  let acknowledged = false;
  const ack = () => {
    if (!acknowledged) {
      acknowledged = true;
      job.acknowledged = true;
    }
  };
  // Narrowed rather than passed by reference: the type omits `deadline`, and handing over
  // the client clock would still expose it to JS callers and to anyone reaching past the type.
  const job: Partial<EnrichedActivatedJob> = {
    ...raw,
    log,
    clock: { now: () => clock.now(), sleep: (ms, signal) => clock.sleep(ms, signal) },
  };
  job.complete = async (
    variables: { [k: string]: any } = {},
    result?: JobResult
  ): Promise<JobActionReceipt> => {
    try {
      await runTerminalAction(job, 'complete', () =>
        client.completeJob(
          {
            variables,
            jobKey: raw.jobKey,
            ...(result !== undefined && { result }),
            ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
          },
          jobCommandCallOptions(job)
        )
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.fail = async (reason: JobFailureConfiguration): Promise<JobActionReceipt> => {
    try {
      await runTerminalAction(job, 'fail', () =>
        client.failJob(
          {
            ...reason,
            jobKey: raw.jobKey,
            ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
          },
          jobCommandCallOptions(job)
        )
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.error = async (error: JobErrorRequest): Promise<JobActionReceipt> => {
    try {
      await runTerminalAction(job, 'error', () =>
        client.throwJobError(
          {
            ...error,
            jobKey: raw.jobKey,
            ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
          },
          jobCommandCallOptions(job)
        )
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.cancelWorkflow = async (): Promise<JobActionReceipt> => {
    try {
      // Serialized with the job's terminal commands: never sent once a command may have
      // been applied (e.g. a fail still in flight), so it cannot replace the intended one.
      await runTerminalAction(job, 'cancelWorkflow', () =>
        client.cancelProcessInstance({
          processInstanceKey: raw.processInstanceKey,
        })
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.ignore = async (): Promise<JobActionReceipt> => {
    ack();
    return JobActionReceipt;
  };
  job.modifyJobTimeout = ({ newTimeoutMs }: { newTimeoutMs: number }) => {
    // The activation deadline no longer bounds the lease (even if this call's outcome is
    // unknown), so within-lease retries stop using it.
    markJobDeadlineStale(job);
    markJobDeadlineStale(raw);
    return client.updateJob({
      changeset: { timeout: newTimeoutMs },
      jobKey: raw.jobKey,
      ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
    });
  };
  job.modifyRetries = ({ retries }: { retries: number }) =>
    client.updateJob({
      changeset: { retries },
      jobKey: raw.jobKey,
      ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
    });
  return job as EnrichedActivatedJob;
}
