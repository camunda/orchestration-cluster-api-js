/**
 * Worker thread entry point for the shared ThreadPool.
 *
 * Each thread in the pool runs this script. It:
 * 1. Waits for job messages on parentPort
 * 2. Dynamically imports and caches the handler module per handlerModule path
 * 3. Creates a client proxy + job proxy per job
 * 4. Calls the handler, sends back the result
 *
 * Threads are generic — the handler module is specified per-job, not per-thread.
 * Handlers are cached by module path so each import happens only once per thread.
 */
import { parentPort } from 'node:worker_threads';
import { createClientProxy } from './clientProxy.ts';
import { type JobCommandErrorMeta, jobCommandErrorMeta } from './jobCommandMeta.ts';
import { type JobFailureOptions, jobFailureOptionsOf } from './jobFailure.ts';
import { toModuleSpecifier } from './moduleSpecifier.ts';
import { createJobProxy, createOrderedClient, isSendable } from './threadJobProxy.ts';

if (!parentPort) {
  throw new Error('threadWorkerEntry must run inside a worker_threads Worker');
}

interface JobMessage {
  type: 'job';
  /** Unique ID for this job dispatch (correlates response) */
  taskId: string;
  /** Serialized job data (plain object, no methods) */
  jobData: Record<string, unknown>;
  /** Handler module path — resolved per job, cached per thread */
  handlerModule: string;
}

interface JobResult {
  type: 'job-result';
  taskId: string;
  ok: boolean;
  error?: string;
  /** Job-command classification metadata of the handler's error, if any. */
  errorMeta?: JobCommandErrorMeta;
  /** Failure options of a thrown JobFailureError, for the automatic failJob. */
  failOptions?: JobFailureOptions;
  /** When the handler acknowledged the job via complete/fail/error,
   *  the action is captured here for the main thread to execute. */
  completionAction?: {
    method: string;
    args: unknown[];
  };
  /** Set when the handler threw after sending a terminal command: the error message.
   *  The main thread fails the job with it if that command is rejected unsent. */
  autoFailSkipped?: string;
  /** Every sendable terminal command the handler issued, in order (see threadJobProxy). */
  terminalActions?: Array<{ method: string; args: unknown[] }>;
}

/** Terminal job commands: once one is sent, the worker sends no automatic one. */
const TERMINAL_METHODS = new Set([
  'completeJob',
  'failJob',
  'throwJobError',
  'cancelProcessInstance',
]);

/**
 * The completion action to report. Once a direct terminal call flushed queued actions
 * (see createOrderedClient), only the still-queued ones may be reported: the flushed ones
 * were already sent and must not be sent again.
 */
function reportedAction(job: any, action: any): any {
  if (job?._flushed) return job._terminalActions?.[0];
  return action || undefined;
}

/** Wait for the job's pending ordered direct terminal calls (never rejects). */
async function settleOrderedCalls(job: any): Promise<void> {
  try {
    await job?._orderedCallsSettled?.();
  } catch {
    /* outcome handled by the main thread's ledger */
  }
}

/** Wait until the job's ordered direct terminal calls reached the main thread (never rejects). */
async function dispatchOrderedCalls(job: any): Promise<void> {
  try {
    await (job?._orderedCallsDispatched ?? job?._orderedCallsSettled)?.();
  } catch {
    /* outcome handled by the main thread's ledger */
  }
}

/** Post a result; false when it cannot be cloned (e.g. a function in the payload). */
function tryPost(result: JobResult): boolean {
  try {
    parentPort!.postMessage(result);
    return true;
  } catch {
    return false;
  }
}

/** Cache of loaded handlers keyed by module path. Each thread loads a handler once per unique path. */
const handlerCache = new Map<string, (job: any, client: any) => Promise<any>>();

async function loadHandler(
  handlerModule: string
): Promise<(job: any, client: any) => Promise<any>> {
  const cached = handlerCache.get(handlerModule);
  if (cached) return cached;

  const mod = await import(toModuleSpecifier(handlerModule));
  const handler = mod.default ?? mod.handler;
  if (typeof handler !== 'function') {
    throw new Error(
      `Threaded handler module '${handlerModule}' must export a default function or named 'handler' export`
    );
  }
  handlerCache.set(handlerModule, handler);
  return handler;
}

parentPort.on('message', async (msg: JobMessage & { clientPort?: any }) => {
  if (msg.type !== 'job') return;

  const { taskId, jobData, handlerModule, clientPort } = msg as JobMessage & {
    clientPort: import('node:worker_threads').MessagePort;
  };

  let job: any;
  try {
    const handlerFn = await loadHandler(handlerModule);

    // Create a client proxy for this job's MessagePort
    const clientProxy = createClientProxy(clientPort);

    // Build a job-like object with proxied action methods
    job = createJobProxy(jobData, clientProxy);

    // Direct terminal calls for this job are sent after the job's queued helper actions.
    await handlerFn(job, createOrderedClient(job, clientProxy));

    // Let un-awaited direct terminal calls reach the main thread before the channel closes.
    await settleOrderedCalls(job);

    // If the handler never acknowledged the job (no complete/fail/error/ignore),
    // treat it as an error so the broker can retry rather than silently dropping it.
    if (!job.acknowledged) {
      const result: JobResult = {
        type: 'job-result',
        taskId,
        ok: false,
        error:
          `Handler for '${handlerModule}' returned without acknowledging the job. ` +
          'Call job.complete(), job.fail(), job.error(), or job.ignore().',
      };
      parentPort!.postMessage(result);
      return;
    }

    // A command whose payload the main thread cannot serialize is provably never sent:
    // report it as a handler error so the worker fails the job instead of dropping it.
    if (job._completionAction && !isSendable(job._completionAction)) {
      throw new Error(`Job command '${job._completionAction.method}' payload is not serializable`);
    }
    const result: JobResult = {
      type: 'job-result',
      taskId,
      ok: true,
      completionAction: reportedAction(job, job._completionAction),
      ...(job._terminalActions?.length ? { terminalActions: job._terminalActions } : {}),
    };
    // An uncloneable payload never reaches the main thread: report it as a handler error.
    if (!tryPost(result)) {
      throw new Error('Job command payload could not be sent to the main thread (not cloneable)');
    }
  } catch (err: any) {
    // Report the handler's error as soon as its commands reached the main thread: their
    // outcomes are settled there (terminal ledger), not by keeping this thread busy.
    await dispatchOrderedCalls(job);
    const failOptions = wireFailureOptions(jobFailureOptionsOf(err));
    // The handler already issued a terminal command (complete/fail/throwError) for this
    // activation before throwing: send that command and never an automatic failJob —
    // unless the command provably cannot be sent (unserializable or uncloneable payload).
    const action = job?._terminalAction;
    if (action && TERMINAL_METHODS.has(action.method) && isSendable(action)) {
      const result: JobResult = {
        type: 'job-result',
        taskId,
        ok: true,
        completionAction: reportedAction(job, action),
        autoFailSkipped: err?.message || String(err),
        ...(failOptions ? { failOptions } : {}),
        ...(job._terminalActions?.length ? { terminalActions: job._terminalActions } : {}),
      };
      if (tryPost(result)) return;
      // Uncloneable failure options must never discard an already queued terminal command.
      if (failOptions && tryPost({ ...result, failOptions: undefined })) return;
    }
    const result: JobResult = {
      type: 'job-result',
      taskId,
      ok: false,
      error: err?.message || String(err),
      errorMeta: jobCommandErrorMeta(err),
      ...(failOptions ? { failOptions } : {}),
    };
    if (!tryPost(result) && !(failOptions && tryPost({ ...result, failOptions: undefined }))) {
      tryPost({ type: 'job-result', taskId, ok: false, error: String(err?.message ?? err) });
    }
  } finally {
    // Close this job's client port
    if (clientPort && typeof clientPort.close === 'function') {
      clientPort.close();
    }
  }
});

/**
 * Structured cloning drops prototypes (a class's toJSON), so post failure options in
 * their wire JSON form. Options that cannot be serialized are passed through unchanged;
 * the post fallbacks above then drop them if they are also uncloneable.
 */
function wireFailureOptions(opts: JobFailureOptions | undefined): JobFailureOptions | undefined {
  if (!opts) return opts;
  try {
    const wire = JSON.stringify(opts, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
    return wire === undefined ? opts : JSON.parse(wire);
  } catch {
    return opts;
  }
}

// Signal ready
parentPort.postMessage({ type: 'ready' });
