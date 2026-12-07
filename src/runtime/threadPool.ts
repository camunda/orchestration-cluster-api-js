/**
 * Shared thread pool for ThreadedJobWorkers.
 *
 * Owned by CamundaClient and shared across all threaded workers in the process.
 * Each thread is generic — the handler module path is sent with each job message,
 * and threads cache loaded handlers by module path.
 *
 * Node built-ins come from the `#platform` seam, so browser bundles never see a
 * `node:` specifier (the browser build resolves `node` to `undefined`).
 */

import type { CamundaClient } from '../gen/CamundaClient';
import { installClientCallHandler } from './clientProxy';
import { errorWithJobCommandMeta, type JobCommandErrorMeta } from './jobCommandMeta';
import { type JobFailureOptions, withJobFailureOptions } from './jobFailure';
import type { NodeBuiltins } from './platform/types';
import { node } from '#platform';

/**
 * Minimal structural view of a `node:worker_threads` Worker — only the members the pool
 * actually uses. Typing the public `PoolWorker.worker` field structurally (rather than as
 * `import('node:worker_threads').Worker`) keeps `node:worker_threads` out of the published
 * `.d.ts`, so downstream consumers do not need `@types/node` to typecheck against this
 * package's types. A real Node `Worker` is structurally assignable to this. The runtime
 * implementation still constructs and uses the genuine Node Worker internally.
 */
export interface WorkerHandle {
  postMessage(value: unknown, transferList?: readonly unknown[]): void;
  terminate(): Promise<number>;
  on(event: 'message', listener: (msg: any) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
}

export interface PoolWorker {
  worker: WorkerHandle;
  busy: boolean;
  ready: boolean;
  /** The taskId currently being processed by this worker (if busy). */
  currentTaskId?: string;
}

export interface PendingJob {
  resolve: (
    ok: boolean,
    completionAction?: { method: string; args: unknown[] },
    handlerError?: string,
    terminalActions?: Array<{ method: string; args: unknown[] }>,
    failOptions?: JobFailureOptions
  ) => void;
  reject: (err: Error) => void;
  /** Job-command metadata to attach when the thread running this task is lost. */
  lostThreadMeta?: () => JobCommandErrorMeta | undefined;
}

/** Lazily resolved Node.js modules (avoids top-level node: imports for browser bundlers). */
interface NodeModules {
  MessageChannel: typeof import('node:worker_threads').MessageChannel;
  randomUUID: typeof import('node:crypto').randomUUID;
}

export class ThreadPool {
  private _pool: PoolWorker[] = [];
  private _pending: Map<string, PendingJob> = new Map();
  /** Threads that errored or exited. They never receive another task. */
  private _dead: WeakSet<PoolWorker> = new WeakSet();
  private _node!: NodeModules;
  private _log: ReturnType<CamundaClient['logger']>;
  private _client: CamundaClient;
  private _ready: Promise<void>;
  private _terminated = false;
  private _entryPath = '';
  private _Worker!: typeof import('node:worker_threads').Worker;
  private _onThreadReady?: () => void;
  private _respawnAbort = new AbortController();
  private static readonly RESPAWN_MAX_DELAY_MS = 5_000;

  constructor(client: CamundaClient, size?: number) {
    // Synchronous platform guard: threaded workers are Node-only. This must
    // throw here — not only in the async `_init` — so `createThreadedJobWorker()`
    // rejects the unsupported runtime immediately instead of returning an
    // unusable handle whose auto-start path merely logs the async rejection.
    if (!node) {
      throw new Error('Threaded job workers are only available in Node.js environments');
    }
    this._client = client;
    this._log = client.logger().scope('thread-pool');
    this._ready = this._init(size);
  }

  /** Resolves when all threads have been spawned and signalled ready. */
  get ready(): Promise<void> {
    return this._ready;
  }

  /** Total number of threads in the pool. */
  get size(): number {
    return this._pool.length;
  }

  /** Number of threads currently processing a job. */
  get busyCount(): number {
    return this._pool.filter((pw) => pw.busy).length;
  }

  /** Number of threads that are ready and idle. */
  get idleCount(): number {
    return this._pool.filter((pw) => pw.ready && !pw.busy).length;
  }

  /** Register a callback invoked whenever a thread becomes ready or idle. */
  set onThreadReady(cb: (() => void) | undefined) {
    this._onThreadReady = cb;
  }

  /** Find the first ready & idle thread. */
  getIdleWorker(): PoolWorker | undefined {
    return this._pool.find((pw) => pw.ready && !pw.busy && !this._dead.has(pw));
  }

  /**
   * Dispatch a serialized job to a specific idle worker.
   * The caller is responsible for checking idleness first.
   */
  async dispatch(
    pw: PoolWorker,
    jobData: Record<string, unknown>,
    handlerModule: string,
    callbacks: {
      /**
       * `handlerError` is set when the handler threw after issuing a terminal command.
       * `terminalActions` lists every sendable terminal command the handler issued, in order.
       */
      onComplete: (
        completionAction?: { method: string; args: unknown[] },
        handlerError?: string,
        terminalActions?: Array<{ method: string; args: unknown[] }>,
        /** Failure options of a thrown JobFailureError, for the automatic failJob. */
        failOptions?: JobFailureOptions
      ) => void;
      onError: (err: Error) => void;
      /** Retry context for the job's own commands awaited through the client proxy. */
      jobContext?: Omit<import('./clientProxy').ClientCallJobContext, 'jobKey'>;
    }
  ): Promise<void> {
    // A caller may hold a thread it picked as idle before that thread died. Posting to a
    // dead thread is silently dropped, so the task would wait forever with its permit
    // held. Refuse it before any bookkeeping: the caller fails the job and frees the permit.
    if (this._dead.has(pw) || !this._pool.includes(pw)) {
      throw new Error('Worker thread is dead or no longer part of the pool');
    }
    const { randomUUID, MessageChannel } = this._node;
    const taskId = randomUUID();
    pw.busy = true;
    pw.currentTaskId = taskId;

    // Everything from here to the hand-off is guarded: any of it can throw (an exhausted
    // channel allocator, a failing port subscription, a payload that cannot be cloned), and
    // the thread is already marked busy. The ports created so far are tracked so the
    // rollback closes exactly the ones that exist.
    let mainPort: import('node:worker_threads').MessagePort | undefined;
    let workerPort: import('node:worker_threads').MessagePort | undefined;
    try {
      this._log.trace(() => ['pool.dispatch', { taskId, jobKey: jobData.jobKey, handlerModule }]);

      const channel = new MessageChannel();
      mainPort = channel.port1;
      workerPort = channel.port2;
      const main = mainPort;
      const tracker = installClientCallHandler(main, this._client, {
        ...(callbacks.jobContext ?? {}),
        jobKey:
          jobData?.jobKey === undefined || jobData?.jobKey === null
            ? undefined
            : String(jobData.jobKey),
      });

      this._pending.set(taskId, {
        resolve: (
          _ok: boolean,
          completionAction?: { method: string; args: unknown[] },
          handlerError?: string,
          terminalActions?: Array<{ method: string; args: unknown[] }>,
          failOptions?: JobFailureOptions
        ) => {
          this._log.trace(() => [
            'pool.resolve',
            { taskId, hasAction: !!completionAction, method: completionAction?.method },
          ]);
          this._pending.delete(taskId);
          main.close();
          callbacks.onComplete(completionAction, handlerError, terminalActions, failOptions);
        },
        lostThreadMeta: () =>
          tracker.lostThreadMeta(
            jobData?.jobKey === undefined || jobData?.jobKey === null
              ? undefined
              : String(jobData.jobKey)
          ),
        reject: (err: Error) => {
          this._pending.delete(taskId);
          main.close();
          callbacks.onError(err);
        },
      });

      pw.worker.postMessage(
        { type: 'job', taskId, jobData, handlerModule, clientPort: workerPort },
        [workerPort]
      );
    } catch (err) {
      // The thread never received the task, so nothing will ever answer it. Undo everything
      // registered above so the thread is not left busy, the task is not left pending and
      // the ports do not leak. The task is dropped without invoking its callbacks: the
      // failure is reported to the caller by this rejection alone, so the caller settles
      // the job exactly once.
      this._pending.delete(taskId);
      pw.busy = false;
      pw.currentTaskId = undefined;
      for (const port of [mainPort, workerPort]) {
        try {
          port?.close();
        } catch {
          /* closing a port that is already closed is not a reason to mask the failure */
        }
      }
      // The thread is idle again. Jobs queued behind it by another worker would otherwise
      // wait for a readiness signal that only a completed job or a respawn sends; the
      // failing worker drains only its own queue. The notification is deferred to a
      // microtask: called inline it would re-enter the worker's drain from inside each
      // failed dispatch, nesting one drain per queued job when many fail in a row. A
      // throwing callback must not become an unhandled error.
      queueMicrotask(() => {
        try {
          this._onThreadReady?.();
        } catch (notifyErr) {
          this._log.error('thread.ready.callback.error', notifyErr);
        }
      });
      throw err;
    }
  }

  /** Terminate all threads and reject any in-flight tasks. */
  terminate(): void {
    this._terminated = true;
    this._respawnAbort.abort();
    for (const pw of this._pool) {
      pw.worker.terminate().catch(() => {});
    }
    this._pool = [];
    // Reject all pending tasks so callers don't hang.
    for (const [, pending] of this._pending) {
      pending.reject(errorWithJobCommandMeta('Thread pool terminated', pending.lostThreadMeta?.()));
    }
    this._pending.clear();
  }

  /**
   * Take a thread that errored/exited out of dispatch at once, reject its in-flight task
   * (so its permit is released) and wake the queue so jobs waiting behind it go to live
   * threads instead of waiting for a respawn.
   */
  private _rejectWorkerTask(pw: PoolWorker, message: string): void {
    const firstDeath = !this._dead.has(pw);
    this._dead.add(pw);
    pw.ready = false;
    pw.busy = false;
    if (pw.currentTaskId) {
      const pending = this._pending.get(pw.currentTaskId);
      if (pending) {
        this._pending.delete(pw.currentTaskId);
        // A job command the handler sent may still be in flight (or already applied) on
        // the main thread; carry its outcome so no follow-up failJob is sent for it.
        pending.reject(errorWithJobCommandMeta(message, pending.lostThreadMeta?.()));
      }
      pw.currentTaskId = undefined;
    }
    if (firstDeath && !this._terminated) {
      queueMicrotask(() => {
        try {
          this._onThreadReady?.();
        } catch (notifyErr) {
          this._log.error('thread.ready.callback.error', notifyErr);
        }
      });
    }
  }

  /**
   * Replace a dead worker in the pool with a freshly spawned one. If spawning fails the
   * dead thread keeps its slot (it is in `_dead`, so it is never dispatched to) and the
   * replacement is retried with capped exponential backoff, so a pool can never be left
   * permanently empty with queued jobs holding their permits.
   */
  private _respawn(deadPw: PoolWorker, attempt = 0): void {
    if (this._terminated) return;
    const idx = this._pool.indexOf(deadPw);
    if (idx === -1) return;
    let newPw: PoolWorker;
    try {
      newPw = this._spawnWorker();
    } catch (err) {
      const delay = Math.min(ThreadPool.RESPAWN_MAX_DELAY_MS, 100 * 2 ** attempt);
      this._log.error('thread.respawn.error', { attempt, retryInMs: delay, err });
      // terminate() aborts the wait, so a stopped pool schedules nothing further.
      void this._client.clock.sleep(delay, this._respawnAbort.signal).then(
        () => this._respawn(deadPw, attempt + 1),
        () => {}
      );
      return;
    }
    this._pool[idx] = newPw;
    this._dead.delete(deadPw);
    this._log.info(() => ['thread.respawn', { index: idx, attempt }]);
  }

  /** Create a single worker thread and wire up its event handlers. */
  private _spawnWorker(): PoolWorker {
    const worker = new this._Worker(this._entryPath);
    const pw: PoolWorker = { worker, busy: false, ready: false };

    worker.on('message', (msg: any) => {
      if (msg.type === 'ready') {
        pw.ready = true;
        this._log.debug(() => ['thread.ready']);
        this._onThreadReady?.();
        return;
      }
      if (msg.type === 'job-result') {
        this._log.debug(() => [
          'thread.job-result',
          { taskId: msg.taskId, ok: msg.ok, error: msg.error },
        ]);
        this._log.trace(() => [
          'thread.job-result.detail',
          {
            taskId: msg.taskId,
            hasCompletionAction: !!msg.completionAction,
            method: msg.completionAction?.method,
            pending: this._pending.has(msg.taskId),
          },
        ]);
        pw.busy = false;
        pw.currentTaskId = undefined;
        const pending = this._pending.get(msg.taskId);
        if (pending) {
          if (msg.ok) {
            // Logged as soon as the handler settles: the worker decides on the automatic
            // failJob later, once the handler's terminal commands have settled.
            if (msg.autoFailSkipped) {
              this._log.error('job.handler.error', {
                taskId: msg.taskId,
                err: msg.autoFailSkipped,
              });
            }
            pending.resolve(
              true,
              msg.completionAction,
              msg.autoFailSkipped,
              msg.terminalActions,
              msg.failOptions
            );
          } else {
            pending.reject(
              withJobFailureOptions(
                errorWithJobCommandMeta(msg.error || 'Handler failed', msg.errorMeta),
                msg.failOptions
              )
            );
          }
        } else {
          this._log.warn('thread.job-result.noPending', { taskId: msg.taskId });
        }
        return;
      }
    });

    worker.on('error', (err) => {
      this._log.error('thread.error', err);
      this._rejectWorkerTask(pw, `Worker thread error: ${err.message}`);
      pw.ready = false;
      // Note: 'exit' fires after 'error', so respawn is handled there.
    });

    worker.on('exit', (code) => {
      if (!this._terminated) {
        this._log.warn('thread.exit', { code });
        this._rejectWorkerTask(pw, `Worker thread exited unexpectedly (code ${code})`);
        this._respawn(pw);
      }
    });

    return pw;
  }

  private async _init(requestedSize?: number): Promise<void> {
    // The platform guard lives in the constructor (synchronous): when `node`
    // is undefined the constructor threw before `_init` could run, so the
    // definite presence of the Node built-ins is guaranteed here.
    const n = node as NodeBuiltins;
    const workerThreads = await n.loadWorkerThreads();
    const { path: pathMod, crypto, fs, url } = n;
    this._Worker = workerThreads.Worker;
    const { join } = pathMod;

    this._node = {
      MessageChannel: workerThreads.MessageChannel,
      randomUUID: crypto.randomUUID,
    };

    const cpus = await (async () => {
      try {
        const { os } = n;
        return os.availableParallelism?.() || os.cpus().length;
      } catch {
        return 4;
      }
    })();
    const size = requestedSize ?? cpus;

    // __dirname works in CJS and vitest/tsx, but not in native ESM dist output.
    // Derive directory from import.meta.url when available, falling back to __dirname.
    const dir =
      typeof __dirname !== 'undefined'
        ? __dirname
        : pathMod.dirname(url.fileURLToPath(import.meta.url));
    const jsPath = join(dir, 'threadWorkerEntry.js');
    if (fs.existsSync(jsPath)) {
      // Production: compiled entry sits alongside this file in dist/
      this._entryPath = jsPath;
    } else {
      // Dev/test: running from source (e.g. vitest), look for the compiled entry in dist/
      const distPath = pathMod.resolve(dir, '..', '..', 'dist', 'threadWorkerEntry.js');
      if (!fs.existsSync(distPath)) {
        throw new Error(
          `threadWorkerEntry.js not found at ${jsPath} or ${distPath}. Run "npm run build" first.`
        );
      }
      this._entryPath = distPath;
    }

    for (let i = 0; i < size; i++) {
      this._pool.push(this._spawnWorker());
    }

    this._log.info(() => ['thread-pool.init', { size, entryPath: this._entryPath }]);
  }
}
