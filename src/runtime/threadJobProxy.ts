/**
 * Build a job object with action methods that proxy through the client, used by
 * the threaded worker entry point (`threadWorkerEntry.ts`).
 *
 * Kept in its own module — separate from the worker-thread bootstrap, which
 * throws on import outside a `worker_threads` Worker — so the proxy's behaviour
 * (in particular that EVERY job action forwards the activation `jobLeaseToken` back
 * to the main-thread client) is unit-testable directly, without spinning up a
 * real worker thread.
 *
 * The job data is plain serialized data from the main thread. Completion actions
 * (complete/fail/error/cancelWorkflow) are captured as intent on
 * `job._completionAction` and executed by the main thread; the non-completion
 * actions (modifyJobTimeout/modifyRetries) proxy straight through the client.
 */
import type { JobResult as ApiJobResult } from '../gen/types.gen';
import { withFailRetries } from './failRetries';

// Inline the JobActionReceipt constant to avoid importing the full SDK dependency
// chain (jobWorker.ts → ../gen/CamundaClient → entire SDK) into the worker thread.
const JobActionReceipt = 'JOB_ACTION_RECEIPT' as const;

/**
 * True when a job command's arguments can reach the main thread and be serialized there:
 * they must survive structured cloning (postMessage) and the SDK's JSON body serializer,
 * which turns BigInt into a string (see `jsonBodySerializer`). A command that fails either
 * is provably never sent.
 */
export function isSendable(action: { args: unknown[] }): boolean {
  return snapshotIfSendable(action) !== undefined;
}

/**
 * A deep copy of a sendable action's arguments (see {@link isSendable}), or `undefined`
 * when it cannot be sent. Recording the copy means a handler mutating its payload after
 * issuing the command cannot invalidate (or change) the command already accepted.
 */
function snapshotIfSendable<A extends { args: unknown[] }>(action: A): A | undefined {
  try {
    const toJson = (args: unknown) =>
      JSON.stringify(args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    toJson(action.args);
    const args = typeof structuredClone === 'function' ? structuredClone(action.args) : action.args;
    // Cloning can drop what made the original serializable (a class's toJSON): the snapshot
    // is what gets sent, so it must serialize too.
    toJson(args);
    return deepFreeze({ ...action, args });
  } catch {
    return undefined;
  }
}

/** Freeze a plain-data snapshot so nothing can retarget or alter it while it is queued. */
function deepFreeze<T>(v: T, seen = new Set<unknown>()): T {
  // Object.freeze throws on a non-empty typed array; the clone is already private.
  if (
    v &&
    typeof v === 'object' &&
    !seen.has(v) &&
    !ArrayBuffer.isView(v) &&
    !(v instanceof ArrayBuffer)
  ) {
    seen.add(v);
    for (const k of Object.keys(v)) deepFreeze((v as any)[k], seen);
    Object.freeze(v);
  }
  return v;
}

/** The activation identity, captured once: handler mutation of `job` cannot change it. */
function identityOf(jobData: Record<string, unknown>) {
  return Object.freeze({
    jobKey: jobData.jobKey,
    processInstanceKey: jobData.processInstanceKey,
    jobLeaseToken: jobData.jobLeaseToken,
  });
}

const isTerminal = (a: any): boolean =>
  !!a &&
  (a.method === 'completeJob' ||
    a.method === 'failJob' ||
    a.method === 'throwJobError' ||
    a.method === 'cancelProcessInstance');

export function createJobProxy(jobData: Record<string, unknown>, client: any): any {
  const acknowledged = { value: false };
  const ack = () => {
    acknowledged.value = true;
    job.acknowledged = true;
  };

  const job: any = { ...jobData };
  // Snapshot the key and lease token at creation: every command targets this activation.
  const id = identityOf(jobData);
  const activation = { retries: jobData.retries };
  Object.defineProperty(job, '_identity', { value: id, enumerable: false });
  job._terminalActions = [] as Array<{ method: string; args: unknown[] }>;

  /**
   * Make `pending` the activation's terminal command. Only a sendable command can win:
   * one that provably cannot be sent (circular, uncloneable payload) is kept as the
   * completion action — so the entry point still reports it and fails the job — but does
   * not shadow a later valid complete/fail/error.
   */
  let pending: { method: string; args: unknown[] } | undefined;
  const recordTerminal = () => {
    const raw = pending!;
    pending = undefined;
    const action = snapshotIfSendable(raw);
    if (action) {
      // Every sendable terminal command is kept, in order: the main thread runs them
      // through the activation's terminal state machine, so one rejected unsent there
      // (e.g. local request validation) does not discard a later valid one.
      job._terminalActions.push(action);
      if (isTerminal(job._terminalAction)) return;
      job._completionAction = action;
      job._terminalAction = action;
    } else if (!isTerminal(job._completionAction)) {
      job._completionAction = raw;
    }
  };

  /**
   * Completion actions (complete/fail/error/cancelWorkflow) are stored as intent
   * rather than proxied through the MessagePort. The thread returns immediately,
   * and the main thread executes the API call asynchronously. This keeps threads
   * free for CPU work instead of blocking on I/O round-trips.
   */

  job.complete = async (
    variables: Record<string, unknown> = {},
    result?: ApiJobResult,
    options?: Record<string, unknown>
  ) => {
    ack();
    pending = {
      method: 'completeJob',
      args: [
        {
          ...(options ?? {}),
          variables,
          jobKey: id.jobKey,
          ...(result !== undefined && { result }),
          ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
        },
      ],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.fail = async (reason: any) => {
    ack();
    pending = {
      method: 'failJob',
      args: [
        {
          // Here, not on the main thread: a queued fail reaches it by two paths (reported with
          // the result, or flushed before a direct client call), and both must carry the count.
          ...withFailRetries(reason, activation),
          jobKey: id.jobKey,
          ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
        },
      ],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.error = async (error: any) => {
    ack();
    pending = {
      method: 'throwJobError',
      args: [
        {
          ...error,
          jobKey: id.jobKey,
          ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
        },
      ],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.cancelWorkflow = async () => {
    ack();
    // Recorded with the terminal commands, in order: the main thread's state machine never
    // sends it after an earlier complete/fail/error that may have been applied.
    pending = {
      method: 'cancelProcessInstance',
      args: [{ processInstanceKey: id.processInstanceKey }],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.ignore = async () => {
    ack();
    return JobActionReceipt;
  };

  // Non-completion actions still proxy through the client (rare, need response)
  job.modifyJobTimeout = ({ newTimeoutMs }: { newTimeoutMs: number }) =>
    client.updateJob({
      changeset: { timeout: newTimeoutMs },
      jobKey: id.jobKey,
      ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
    });

  job.modifyRetries = ({ retries }: { retries: number }) =>
    client.updateJob({
      changeset: { retries },
      jobKey: id.jobKey,
      ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
    });

  return job;
}

/** Terminal client methods whose direct call for this job must follow its queued actions. */
function isOwnTerminalCall(
  jobData: { jobKey?: unknown; processInstanceKey?: unknown },
  method: string,
  arg: any
): boolean {
  if (!isTerminal({ method })) return false;
  if (method === 'cancelProcessInstance') {
    return (
      arg?.processInstanceKey != null &&
      jobData.processInstanceKey != null &&
      String(arg.processInstanceKey) === String(jobData.processInstanceKey)
    );
  }
  return arg?.jobKey != null && String(arg.jobKey) === String(jobData.jobKey);
}

/**
 * Wrap the handler's client so a direct terminal call for this job (e.g.
 * `client.failJob({ jobKey })`) is forwarded only after the terminal actions the handler
 * already queued through the job helpers (`job.complete()`, …): those are sent first, in
 * order, so the main thread's terminal state machine sees the commands in the order the
 * handler issued them. Flushed actions are removed from `job._terminalActions`, so the
 * entry point never reports (and the main thread never re-sends) them.
 */
export function createOrderedClient(job: any, client: any): any {
  // The identity is fixed when the activation starts, not read from the (handler-mutable) job.
  const id = job._identity ?? identityOf(job);
  let chain: Promise<unknown> = Promise.resolve();
  let dispatched: Promise<unknown> = Promise.resolve();
  // The entry point awaits this before reporting the result and closing the client channel,
  // so an un-awaited direct terminal call is still delivered after the handler exits.
  job._orderedCallsSettled = () => chain;
  // Resolves once every ordered call has reached the main thread (not once it completes):
  // a handler error can be reported then without waiting on the calls' HTTP requests.
  job._orderedCallsDispatched = () => dispatched;
  return new Proxy(client, {
    get(target, method) {
      const fn = target[method];
      if (typeof method !== 'string' || typeof fn !== 'function') return fn;
      return (...args: unknown[]) => {
        if (!isOwnTerminalCall(id, method, args[0])) return fn.apply(target, args);
        // Freeze the call's arguments now: mutating them while the call waits behind the
        // queued actions must not retarget it to another job and bypass the ledger.
        const frozen = snapshotIfSendable({ args });
        const callArgs = frozen ? frozen.args : args;
        // Capture the helper actions issued BEFORE this call, synchronously: helpers queued
        // after it (while the flush is pending) must follow it, not overtake it.
        const batch: Array<{ method: string; args: unknown[] }> = job._terminalActions.splice(0);
        if (batch.length > 0) job._flushed = true;
        const posted = dispatched.then(async () => {
          for (const queued of batch) {
            // Outcome is the main thread's ledger's concern; the handler did not await it.
            // The main thread enters calls into the ledger in arrival order, so waiting for
            // acceptance (not completion) keeps the order.
            const p = Promise.resolve(target[queued.method](...queued.args));
            p.catch(() => undefined);
            await acceptedOf(p);
          }
          return { call: Promise.resolve(fn.apply(target, callArgs)) };
        });
        const run = posted.then((x) => x.call);
        dispatched = posted.then((x) => acceptedOf(x.call)).catch(() => undefined);
        chain = Promise.all([chain, run.catch(() => undefined)]).then(() => undefined);
        return run;
      };
    },
  });
}

/** Resolves (never rejects) once the main thread received the call; else once it settled. */
function acceptedOf(p: Promise<unknown>): Promise<unknown> {
  const accepted = (p as any)?.accepted;
  return Promise.resolve(accepted ?? p).catch(() => undefined);
}
