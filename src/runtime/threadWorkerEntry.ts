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
import { toModuleSpecifier } from './moduleSpecifier.ts';
import { createJobProxy } from './threadJobProxy.ts';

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
  /** When the handler acknowledged the job via complete/fail/error,
   *  the action is captured here for the main thread to execute. */
  completionAction?: {
    method: string;
    args: unknown[];
  };
  /** Set when the handler threw after sending a terminal command: the error message. */
  autoFailSkipped?: string;
}

/** Terminal job commands: once one is sent, the worker sends no automatic one. */
const TERMINAL_METHODS = new Set(['completeJob', 'failJob', 'throwJobError']);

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

    await handlerFn(job, clientProxy);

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

    const result: JobResult = {
      type: 'job-result',
      taskId,
      ok: true,
      completionAction: job._completionAction || undefined,
    };
    parentPort!.postMessage(result);
  } catch (err: any) {
    // The handler already issued a terminal command (complete/fail/throwError) for this
    // activation before throwing: send that command and never an automatic failJob.
    const action = job?._completionAction;
    if (action && TERMINAL_METHODS.has(action.method)) {
      const result: JobResult = {
        type: 'job-result',
        taskId,
        ok: true,
        completionAction: action,
        autoFailSkipped: err?.message || String(err),
      };
      parentPort!.postMessage(result);
      return;
    }
    const result: JobResult = {
      type: 'job-result',
      taskId,
      ok: false,
      error: err?.message || String(err),
      errorMeta: jobCommandErrorMeta(err),
    };
    parentPort!.postMessage(result);
  } finally {
    // Close this job's client port
    if (clientPort && typeof clientPort.close === 'function') {
      clientPort.close();
    }
  }
});

// Signal ready
parentPort.postMessage({ type: 'ready' });
