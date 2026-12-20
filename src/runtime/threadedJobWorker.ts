import type { z } from 'zod';
import type { CamundaClient } from '../gen/CamundaClient';
import type { ActivateJobsResponses, TenantFilterEnum, TenantId } from '../gen/types.gen';
import {
  type AuthBackoffConfig,
  type AuthBackoffGate,
  type AuthFailureBackoffWorkerConfig,
  activationErrorStatus,
  authBackoffGateFor,
  boundedAuthWait,
  cancelableProbe,
  isAuthRejectionStatus,
  logAuthEdge,
  resolveAuthBackoffConfig,
} from './authBackoff';
import { TERMINAL_COMMAND } from './clientProxy';
import { isPresentWhenUnsupportedError } from './errors';
import {
  type EnrichedActivatedJob,
  jobCommandCallOptions,
  runTerminalAction,
  terminalActionsSettled,
  terminalCommandSent,
} from './jobActions';
import { autoFailBody, type JobFailureOptions, jobFailureOptionsOf } from './jobFailure';
import { leaseHandleOf } from './jobLeaseRegistry';
import type { JobActionReceipt } from './jobWorker';
import { classifyJobCommandFailure, logJobCommandFailure } from './jobWorker';
import {
  DEFAULT_POLL_BACKOFF_MAX_MS,
  DEFAULT_POLL_BACKOFF_MIN_MS,
  isActivationBackpressure,
  nextActivationRetryDelayMs,
  nextBackpressureDelay,
} from './pollBackoff';
import { isJobCommandOperation, type JobCommandRetryConfig } from './retry';
import { isProvablyUnsent } from './sendTracking';
import type { ThreadPool } from './threadPool';
import { classifyDispatchError, projectValidationFailure } from './validationLogging';
import { WorkerActivation, workerActivationObserveOnly } from './workerActivation';
import { stopWorkerGracefully } from './workerGracefulStop';
import { WorkerStartGate } from './workerStartGate';
import { resolveWorkerTenantScope } from './workerTenants';

type ActivatedJobResult = ActivateJobsResponses[200]['jobs'][number];

/**
 * The job object received by a threaded handler.
 * Same shape as EnrichedActivatedJob but without the logger (not available across threads).
 */
/**
 * `clock` is omitted alongside `log` for the same reason: both are live in-process objects,
 * and a pinned clock cannot cross the worker-thread boundary. Threaded handlers use ambient
 * time — see camunda/orchestration-cluster-api-js#450.
 */
export type ThreadedJob = Omit<EnrichedActivatedJob, 'log' | 'clock'>;

/**
 * Handler function signature for threaded job workers.
 *
 * Import this type in your handler module for full intellisense on `job` and `client`:
 *
 * ```ts
 * import type { ThreadedJobHandler } from '@camunda8/orchestration-cluster-api';
 *
 * const handler: ThreadedJobHandler = async (job, client) => {
 *   // full intellisense for job.variables, job.complete(), client.publishMessage(), etc.
 *   return job.complete({ result: 'done' });
 * };
 * export default handler;
 * ```
 */
export type ThreadedJobHandler = (
  job: ThreadedJob,
  client: CamundaClient
) => Promise<JobActionReceipt> | JobActionReceipt;

/**
 * Configuration for a threaded job worker.
 * Same as JobWorkerConfig but replaces `jobHandler` with `handlerModule`.
 */
export interface ThreadedJobWorkerConfig<
  In extends z.ZodTypeAny = any,
  Out extends z.ZodTypeAny = any,
  Headers extends z.ZodTypeAny = any,
> extends AuthFailureBackoffWorkerConfig {
  /** Absolute or relative path to a JS/TS module that exports a default handler function.
   *  The function signature must be: `(job, client) => Promise<JobActionReceipt>` */
  handlerModule: string;
  /** Zod schema for variables in the activated job */
  inputSchema?: In;
  /** Zod schema for variables in the complete command */
  outputSchema?: Out;
  /** Zod schema for custom headers in the activated job */
  customHeadersSchema?: Headers;
  /** Delay (ms) before re-polling after an empty activation (Ada `activate.empty-pacing`). Re-polls immediately after a batch with jobs. Default `100`. */
  pollIntervalMs?: number;
  /**
   * Floor (ms) of the exponential backoff applied between *failed* activation
   * requests (connection refused, connect timeout, broker restart, LAN blip …).
   * The first retry waits ≈ this/2–this ms; subsequent consecutive failures
   * double the window up to {@link pollBackoffMaxMs}, with jitter, and reset to
   * zero on the first successful (or empty) poll. Default `2000` (Ada `activate.error-backoff`). Set to `0` to disable backoff (failed polls then fall back to {@link pollIntervalMs} rather than retrying immediately).
   */
  pollBackoffMinMs?: number;
  /**
   * Ceiling (ms) of the between-failed-poll exponential backoff. Default `60000` (Ada `activate.error-backoff`).
   * Also caps the independent backpressure backoff (429, or 503 `RESOURCE_EXHAUSTED`), which
   * starts at a 500 ms ceiling and doubles (Ada `activate.backpressure-pacing`).
   */
  pollBackoffMaxMs?: number;
  /** Immediately start polling for work - default `true` */
  autoStart?: boolean;
  /** Concurrency limit — default `10`. Overridden by CAMUNDA_WORKER_MAX_CONCURRENT_JOBS env var. */
  maxParallelJobs?: number;
  /**
   * The request will be completed when at least one job is activated or after the requestTimeout.
   * If the requestTimeout = 0, the request will be completed after a default configured timeout in the broker.
   * To immediately complete the request when no job is activated set the requestTimeout to a negative value
   */
  pollTimeoutMs?: number;
  /** Job activation timeout in ms — default `60000`. Overridden by CAMUNDA_WORKER_TIMEOUT env var. */
  jobTimeoutMs?: number;
  /** Zeebe job type */
  jobType: string;
  /** Optional list of variable names to fetch during activation */
  fetchVariables?: In extends z.ZodTypeAny ? Array<Extract<keyof z.infer<In>, string>> : string[];
  /** Tenants to activate jobs for. See {@link JobWorkerConfig.tenantIds}. */
  tenantIds?: Array<TenantId | string>;
  /** Tenant filtering strategy for activation. See {@link JobWorkerConfig.tenantFilter}. */
  tenantFilter?: TenantFilterEnum;
  /**
   * Activate jobs with a lease — default `false`.
   *
   * When `true`, each activated job is assigned a distinct, opaque lease token
   * (`ActivatedJobResult.jobLeaseToken`) that is automatically threaded back into the
   * fenced `complete` / `fail` / `error` commands. See {@link JobWorkerConfig.withLease}.
   *
   * Note: the threaded `jobHandler` intentionally keeps the base job shape
   * (`jobLeaseToken` remains optional/nullable); the token is threaded back into
   * fenced commands automatically, so handlers do not read it directly.
   */
  withLease?: boolean;
  /**
   * Job-command retry rule for this worker; overrides the client config. See
   * {@link JobWorkerConfig.jobCommandRetry}.
   */
  jobCommandRetry?: Partial<JobCommandRetryConfig>;
  /** Optional explicit name */
  workerName?: string;
  /**
   * Maximum random delay (in seconds) before the worker starts polling.
   * When multiple application instances restart simultaneously, this spreads out
   * initial activation requests to avoid saturating the server.
   * `0` (the default) means no delay.
   */
  startupJitterMaxSeconds?: number;
  /**
   * Validate any provided input, output, customheader schema
   * default: false
   **/
  validateSchemas?: boolean;
  /**
   * Number of threads in the shared pool (used only when the pool is first created;
   * subsequent workers share the existing pool).
   * Default: number of CPU cores available to the process.
   */
  threadPoolSize?: number;
}

/**
 * Internal shape after constructor defaults are applied: the defaulted fields
 * become required so the class body needs no non-null assertions on them. The
 * constructor's spread literal is checked against this type, so adding a new
 * defaulted field here without a matching default in the spread is a compile error.
 */
type ResolvedThreadedJobWorkerConfig = ThreadedJobWorkerConfig & {
  pollIntervalMs: number;
  pollBackoffMinMs: number;
  pollBackoffMaxMs: number;
  autoStart: boolean;
  validateSchemas: boolean;
  maxParallelJobs: number;
  jobTimeoutMs: number;
  withLease: boolean;
  /** Explicit tenants; empty means fall back to the client configuration at activation. */
  tenantIds: Array<TenantId | string>;
};

let _workerCounter = 0;

const DEFAULT_LONGPOLL_TIMEOUT = 0;

/**
 * A job worker that runs handler logic in a shared pool of worker_threads,
 * keeping the main Node.js event loop free for polling and I/O.
 *
 * The thread pool is owned by CamundaClient and shared across all threaded workers.
 * Each thread is generic — the handler module path is sent with each job,
 * and threads cache loaded handlers by module path.
 */
export class ThreadedJobWorker {
  private _client: CamundaClient;
  private _pool: ThreadPool;
  private _cfg: ResolvedThreadedJobWorkerConfig;
  private _maxParallelJobs: number;
  private _jobTimeoutMs: number;
  private _name: string;
  /** Kernel-backed activation slots and AIMD limit (see workerActivation.ts). */
  private _activation: WorkerActivation;
  /** The pending poll wait is a capacity wait (the worker was full). */
  private _waitingForCapacity = false;
  /** Commands / failJobs still settling after their permit was released (awaited by stopGracefully). */
  private readonly _backgroundSettlements = new Set<Promise<unknown>>();
  private _stopped = false;
  /** Set by stop() (not stopGracefully): queued jobs are dropped instead of dispatched. */
  private _hardStopped = false;
  private _pollWait: AbortController | null = null;
  private _inFlightActivation: any = null;
  /** Consecutive failed activation requests; drives the retry backoff, reset on success. */
  private _consecutiveActivationErrors = 0;
  /** Backpressure backoff ceiling (ms); 0 until backpressure, reset on any successful poll. */
  private _backpressureCeilingMs = 0;
  /** Client-shared 401/403 state: one probe per window across all of the client's workers. */
  private _authGate: AuthBackoffGate;
  private _authCfg: AuthBackoffConfig;
  private _authPolicyConflict = false;
  private _log: ReturnType<CamundaClient['logger']>;
  private _jobQueue: Array<{ raw: ActivatedJobResult & Partial<EnrichedActivatedJob> }> = [];
  private _startGate: WorkerStartGate;

  constructor(client: CamundaClient, pool: ThreadPool, cfg: ThreadedJobWorkerConfig) {
    this._client = client;
    this._pool = pool;
    // Nullish-coalesce each defaulted field so an explicitly-passed `undefined`
    // cannot wipe out a required runtime default (a plain `{...defaults, ...cfg}`
    // spread would let `maxParallelJobs: undefined` override the default).
    this._cfg = {
      ...cfg,
      pollIntervalMs: cfg.pollIntervalMs ?? 100,
      pollBackoffMinMs: cfg.pollBackoffMinMs ?? DEFAULT_POLL_BACKOFF_MIN_MS,
      pollBackoffMaxMs: cfg.pollBackoffMaxMs ?? DEFAULT_POLL_BACKOFF_MAX_MS,
      autoStart: cfg.autoStart ?? true,
      validateSchemas: cfg.validateSchemas ?? false,
      maxParallelJobs: cfg.maxParallelJobs ?? 10,
      jobTimeoutMs: cfg.jobTimeoutMs ?? 60_000,
      withLease: cfg.withLease ?? false,
      tenantIds: cfg.tenantIds ? [...cfg.tenantIds] : [],
    };
    this._maxParallelJobs = this._cfg.maxParallelJobs;
    this._authGate = authBackoffGateFor(client);
    {
      const adopted = this._authGate.adopt(resolveAuthBackoffConfig(cfg));
      this._authCfg = adopted.policy;
      this._authPolicyConflict = adopted.conflict;
    }
    this._activation = new WorkerActivation({
      capacity: this._maxParallelJobs,
      observeOnly: workerActivationObserveOnly(client),
    });
    this._jobTimeoutMs = this._cfg.jobTimeoutMs;
    this._name = cfg.workerName || `threaded-worker-${cfg.jobType}-${++_workerCounter}`;
    this._log = this._client.logger().scope(`worker:${this._name}`);
    if (this._authPolicyConflict) {
      this._log.warn('worker.authBackoff.policyConflict', {
        message:
          'authFailureBackoff* settings differ from the client-level policy fixed by the first worker on this client; using the client-level policy',
        effective: this._authCfg,
      });
    }

    // Drain queued jobs when a thread becomes ready or idle
    this._pool.onThreadReady = () => this._drainQueue();

    // The shared thread pool spawns its threads asynchronously, so the handle is
    // returned before the transport can service a poll. Buffer start requests on
    // the pool's readiness signal.
    this._startGate = new WorkerStartGate(
      () => this._pool.ready,
      () => this._stopped
    );
    if (this._cfg.autoStart) this.start();
  }

  get name() {
    return this._name;
  }
  get activeJobs() {
    return this._activation.inFlight;
  }
  get stopped() {
    return this._stopped;
  }
  /** Number of threads in the shared pool. */
  get poolSize() {
    return this._pool.size;
  }
  /** Number of threads currently processing a job (across all workers). */
  get busyThreads() {
    return this._pool.busyCount;
  }
  /** Resolves when the shared thread pool has finished initialising. */
  get ready(): Promise<void> {
    return this._pool.ready;
  }

  /**
   * Begin polling for jobs. Safe to call at any point: the request is buffered
   * until the shared thread pool is ready, and redundant calls (including an
   * explicit call on an `autoStart` worker) are dropped rather than starting a
   * second poll loop. Once the worker is stopped, `start()` is a no-op.
   */
  start() {
    if (this._stopped) return;
    let jitterMs = 0;
    const accepted = this._startGate.request(
      () => this._beginPolling(jitterMs),
      (err) => this._log.error('worker.start.transportError', err)
    );
    if (!accepted) {
      this._log.debug('worker.start.alreadyRequested');
      return;
    }
    // Drawn at start(), not once the transport is ready, so workers started in sequence draw in order.
    jitterMs = this._drawStartupJitterMs();
    this._log.info('worker.start');
  }

  private _drawStartupJitterMs(): number {
    const jitterMax = this._cfg.startupJitterMaxSeconds ?? 0;
    return jitterMax > 0 ? Math.floor(this._client.random.next() * jitterMax * 1000) : 0;
  }

  private _beginPolling(jitterMs: number) {
    if (jitterMs > 0) {
      this._log.info(() => ['worker.start.jitter', { delayMs: jitterMs }]);
      this._scheduleNext(jitterMs);
    } else {
      this._scheduleNext(0);
    }
  }

  stop() {
    this._stopped = true;
    this._hardStopped = true;
    this._pollWait?.abort();
    this._pollWait = null;
    if (this._inFlightActivation?.cancel) {
      try {
        this._inFlightActivation.cancel();
      } catch {
        /* ignore */
      }
    }
    this._releaseQueuedJobs();
    this._log.info('worker.stop');
  }

  /**
   * Drop every job still queued for a thread and release its concurrency permit. Called on
   * hard stop and when a graceful stop times out: the pool may be terminated, so no thread
   * would ever become idle to take them. The jobs are not failed; each times out on the
   * broker and is re-activated. A graceful stop keeps dispatching queued jobs until then.
   */
  private _releaseQueuedJobs() {
    const dropped = this._jobQueue.splice(0, this._jobQueue.length);
    for (const item of dropped) {
      try {
        this._log.debug(() => ['job.queue.released', { jobKey: item.raw.jobKey }]);
        // Registered at receipt (before it was queued); this activation will never send a
        // command, so its lease record is dropped.
        const handle = leaseHandleOf(item.raw);
        handle?.registry.release(handle);
      } finally {
        this._decrementOnce();
      }
    }
  }

  async stopGracefully(opts?: { waitUpToMs?: number; checkIntervalMs?: number }) {
    // Already-activated jobs waiting for a thread keep draining while polling is halted; they
    // count in activeJobs, so the wait covers them. Only on timeout are the leftovers released.
    const result = await stopWorkerGracefully(
      {
        haltPolling: () => {
          this._stopped = true;
          this._pollWait?.abort();
          this._pollWait = null;
        },
        activeJobs: () => this._activation.inFlight,
        backgroundSettlements: () => this._backgroundSettlements.size,
        inFlightActivation: () => this._inFlightActivation,
        log: this._log,
      },
      opts
    );
    if (result.timedOut) {
      this._hardStopped = true;
      this._releaseQueuedJobs();
    }
    return result;
  }

  // ─── Job dispatch ───

  private _drainQueue() {
    // Re-entrancy guard: a dispatch that fails synchronously releases its permit and calls
    // back into _drainQueue. Recursing once per job would overflow the stack on a large
    // batch of undispatchable jobs, so a nested call only asks the running loop to go again.
    if (this._draining) {
      this._drainRequested = true;
      return;
    }
    this._draining = true;
    try {
      do {
        this._drainRequested = false;
        this._drainQueueOnce();
      } while (this._drainRequested);
    } finally {
      this._draining = false;
    }
  }

  private _draining = false;
  private _drainRequested = false;

  private _drainQueueOnce() {
    this._log.trace(() => [
      'drain.start',
      {
        queued: this._jobQueue.length,
        idle: this._pool.idleCount,
        active: this._activation.inFlight,
      },
    ]);
    if (this._hardStopped) {
      this._releaseQueuedJobs();
      return;
    }
    while (this._jobQueue.length > 0) {
      const idle = this._pool.getIdleWorker();
      if (!idle) {
        this._log.trace(() => ['drain.noIdle', { queued: this._jobQueue.length }]);
        break;
      }
      const item = this._jobQueue.shift()!;
      this._log.trace(() => [
        'drain.dispatch',
        { jobKey: item.raw.jobKey, queued: this._jobQueue.length },
      ]);
      this._dispatchToThread(idle, item.raw);
    }
  }

  /**
   * Hand a job to a worker thread.
   *
   * Synchronous by contract. Both call sites invoke this without `await` or `.catch()`, so
   * an `async` signature turned any throw in here into an unhandled promise rejection —
   * which, under Node's default `--unhandled-rejections=throw`, ends the process — while
   * the job was neither dispatched nor failed and its concurrency permit was never
   * released.
   *
   * Every way dispatch can fail is therefore contained: a synchronous throw (serialization),
   * and a rejection from `ThreadPool.dispatch`, which is itself `async` — a `postMessage`
   * that cannot clone the payload rejects rather than throwing, so a `try`/`catch` alone
   * would not see it. Whichever happens, the job is failed through the normal failure path
   * and its permit released exactly once.
   */
  private _dispatchToThread(
    pw: import('./threadPool').PoolWorker,
    raw: ActivatedJobResult & Partial<EnrichedActivatedJob>
  ): void {
    // One settlement per dispatched job. Whichever arrives first — a pool callback or a
    // dispatch failure — releases the permit; later arrivals are ignored, so a failure that
    // races a callback cannot release the same permit twice.
    let settled = false;
    const settleComplete = () => {
      if (settled) return;
      settled = true;
      // Direct terminal calls the handler left in flight still hold the activation's
      // ledger: track them before the permit goes, so a graceful stop waits for them.
      this._trackBackground(terminalActionsSettled(raw));
      this._decrementOnce();
      this._drainQueue();
    };
    const settleFailure = (errorMessage: string, failOptions?: JobFailureOptions) => {
      if (settled) return;
      settled = true;
      this._failJobAndRelease(raw, errorMessage, failOptions);
    };
    const onDispatchFailure = (err: unknown) => {
      // `_serializeJob` throws RangeError on a variable payload nested deeper than
      // JSON.stringify can recurse, and TypeError on a structure it cannot serialize.
      // Job variables are untrusted input, so neither the payload nor the error message
      // (which can name payload properties) goes to the log or to the broker.
      this._log.error('job.dispatch.error', {
        jobKey: raw.jobKey,
        errorType: classifyDispatchError(err),
      });
      settleFailure('Job payload could not be dispatched to a worker thread');
    };

    try {
      this._dispatchToThreadUnguarded(pw, raw, settleComplete, settleFailure, onDispatchFailure);
    } catch (err) {
      onDispatchFailure(err);
    }
  }

  /** Fail a job through the broker and release its concurrency permit, whatever happens. */
  private _failJobAndRelease(
    raw: ActivatedJobResult & Partial<EnrichedActivatedJob>,
    errorMessage: string,
    failOptions?: JobFailureOptions
  ): void {
    // Through the activation's terminal state machine, as the automatic action: skipped
    // when the handler already sent a terminal command (directly or via a job helper).
    // The handler has settled: release its permit now. Its terminal commands (and this
    // automatic failure, queued behind them) settle in the background, so a stalled HTTP
    // request cannot hold worker capacity; stopGracefully still waits for them.
    this._trackBackground(terminalActionsSettled(raw));
    this._trackBackground(
      runTerminalAction(raw, 'fail', () => this._failJob(raw, errorMessage, failOptions), {
        automatic: true,
      }).catch(() => undefined)
    );
    this._decrementOnce();
    this._drainQueue();
  }

  /** Track work that runs after its permit was released, so stopGracefully waits for it. */
  private _trackBackground(p: Promise<unknown>): void {
    const settling: Promise<unknown> = p
      .catch((err) => this._log.error('job.background.unexpected', err))
      .finally(() => this._backgroundSettlements.delete(settling));
    this._backgroundSettlements.add(settling);
  }

  private _failJob(
    raw: ActivatedJobResult & Partial<EnrichedActivatedJob>,
    errorMessage: string,
    failOptions?: JobFailureOptions
  ): Promise<void> {
    return this._client
      .failJob(
        // A thrown JobFailureError carries its failure options (retries, backoff, variables).
        autoFailBody(raw, errorMessage, failOptions) as any,
        jobCommandCallOptions(raw, this._cfg.jobCommandRetry)
      )
      .then(
        () => undefined,
        (failErr: any) => {
          this._log.error('job.fail.error', failErr);
        }
      );
  }

  private _dispatchToThreadUnguarded(
    pw: import('./threadPool').PoolWorker,
    raw: ActivatedJobResult & Partial<EnrichedActivatedJob>,
    settleComplete: () => void,
    settleFailure: (errorMessage: string, failOptions?: JobFailureOptions) => void,
    onDispatchFailure: (err: unknown) => void
  ): void {
    const jobData = this._serializeJob(raw);

    this._log.trace(() => [
      'dispatch.send',
      { jobKey: raw.jobKey, handler: this._cfg.handlerModule },
    ]);

    const dispatched = this._pool.dispatch(pw, jobData, this._cfg.handlerModule, {
      jobContext: {
        processInstanceKey:
          raw.processInstanceKey == null ? undefined : String(raw.processInstanceKey),
        callOptions: () => jobCommandCallOptions(raw, this._cfg.jobCommandRetry),
        terminalLedger: raw,
      },
      onComplete: (completionAction, handlerError, terminalActions, failOptions) => {
        this._log.trace(() => [
          'dispatch.onComplete',
          {
            jobKey: raw.jobKey,
            hasAction: !!completionAction,
            method: completionAction?.method,
            active: this._activation.inFlight,
          },
        ]);
        // Every terminal command the handler issued, in order (older threads report only
        // the first, as completionAction).
        const actions = terminalActions?.length
          ? terminalActions
          : completionAction
            ? [completionAction]
            : [];
        if (actions.length === 0) {
          this._log.trace(() => ['dispatch.onComplete.noAction', { jobKey: raw.jobKey }]);
          // A handler error still gets the automatic failJob — skipped by the terminal
          // state machine when a command (e.g. one sent directly) already reached the broker.
          if (handlerError !== undefined) settleFailure(handlerError, failOptions);
          else settleComplete();
          return;
        }
        const missing = actions.find((a) => typeof (this._client as any)[a.method] !== 'function');
        if (missing) {
          this._log.error('job.completion.noMethod', {
            jobKey: raw.jobKey,
            method: missing.method,
          });
          if (handlerError !== undefined) settleFailure(handlerError, failOptions);
          else settleComplete();
          return;
        }
        // Execute the commands on the main thread's event loop — concurrently, without
        // blocking any worker thread — through the activation's terminal state machine
        // (see runTerminalAction): each runs in order and is skipped once an earlier one
        // may have been applied, so a command rejected unsent (local validation) does not
        // discard a later valid one. After a handler error, the automatic failJob runs
        // last, as an automatic action: only if no command reached the broker.
        const fired = (async () => {
          for (const { method, args } of actions) {
            const fn = (this._client as any)[method];
            // Job commands get the job's lease deadline and this worker's retry override.
            const callArgs = isJobCommandOperation(method)
              ? [args?.[0], jobCommandCallOptions(raw, this._cfg.jobCommandRetry)]
              : args;
            this._log.trace(() => ['dispatch.completion.fire', { jobKey: raw.jobKey, method }]);
            const outcome = await runTerminalAction(
              raw,
              TERMINAL_COMMAND[method] ?? 'complete',
              () => Promise.resolve().then(() => fn.apply(this._client, callArgs))
            ).catch((err: any) => {
              const cmd = classifyJobCommandFailure(err, raw.jobKey);
              if (cmd) logJobCommandFailure(this._log, raw.jobKey, cmd, err);
              else
                this._log.error('job.completion.error', {
                  jobKey: raw.jobKey,
                  method,
                  status: err?.status,
                  err: err?.message,
                  ...(isProvablyUnsent(err) ? { unsent: true } : {}),
                });
              return 'failed' as const;
            });
            if (outcome === 'sent') {
              this._log.trace(() => ['dispatch.completion.ok', { jobKey: raw.jobKey, method }]);
            } else if (outcome === 'skipped') {
              this._log.debug(() => [
                'job.command.skipped: an earlier terminal command may have been applied',
                { jobKey: raw.jobKey, method },
              ]);
            }
          }
          if (handlerError === undefined) return;
          const auto = await runTerminalAction(
            raw,
            'fail',
            () => this._failJob(raw, handlerError, failOptions),
            { automatic: true }
          );
          if (auto === 'skipped') {
            this._log.debug(() => [
              'job.autoFail.skipped: handler already sent a terminal command',
              { jobKey: raw.jobKey, command: terminalCommandSent(raw) },
            ]);
          }
        })();
        // Registered before settleComplete() releases the permit, so a graceful stop never
        // observes the gap between the two.
        this._trackBackground(fired);
        // The permit is released as soon as the commands are fired: a stalled request must
        // not hold a slot.
        settleComplete();
      },
      onError: (err) => {
        // A job command the handler awaited through the client proxy failed with an
        // unknown outcome or a 404: do not follow it up with failJob (same rule as JobWorker).
        const cmd = classifyJobCommandFailure(err, raw.jobKey);
        if (cmd) {
          logJobCommandFailure(this._log, raw.jobKey, cmd, err);
          settleComplete();
          return;
        }
        this._log.error('job.thread.error', { jobKey: raw.jobKey, err });
        settleFailure(err?.message || 'Thread handler error', jobFailureOptionsOf(err));
      },
    });

    // `ThreadPool.dispatch` is async, so a failure after the callbacks are registered —
    // a `postMessage` that cannot clone the payload, for instance — arrives as a rejection,
    // not as a throw. Without this the job would be dropped with its permit still held and
    // the rejection would go unhandled.
    Promise.resolve(dispatched).catch(onDispatchFailure);
  }

  private _serializeJob(
    raw: ActivatedJobResult & Partial<EnrichedActivatedJob>
  ): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'function') continue;
      // Objects of functions survive the function check but JSON-collapse to `{}`, which
      // would hand a threaded handler a clock whose methods are gone.
      if (key === 'log' || key === 'clock') continue;
      data[key] = value;
    }
    return JSON.parse(JSON.stringify(data));
  }

  // ─── Polling (same pattern as JobWorker) ───

  private _scheduleNext(delayMs: number) {
    if (this._stopped) return;
    const wait = new AbortController();
    this._pollWait = wait;
    // Rejects when stop() aborts the wait; nothing to do in that case.
    void this._client.clock.sleep(delayMs, wait.signal).then(
      () => {
        // A release may have replaced this wait after its timer fired but before this callback
        // ran; the replacement owns the next poll, so a stale callback must not poll too.
        if (this._pollWait !== wait) return;
        this._pollWait = null;
        this._waitingForCapacity = false;
        void this._poll();
      },
      () => {}
    );
  }

  private async _poll() {
    if (this._stopped) return;
    // Belt and braces: the start gate already held the first poll until the pool
    // was ready, so by here this resolves immediately.
    await this._pool.ready;
    // Batch size is the contract kernel's: min(free activation slots, AIMD activation
    // limit). 0 means full (or not admitted): wait for a slot to free up.
    const batchSize = this._activation.nextBatchSize(0);
    if (batchSize <= 0) {
      this._waitingForCapacity = true;
      this._scheduleNext(this._cfg.pollIntervalMs);
      return;
    }
    const body = {
      type: this._cfg.jobType,
      worker: this._name,
      maxJobsToActivate: batchSize,
      requestTimeout: this._cfg.pollTimeoutMs ?? DEFAULT_LONGPOLL_TIMEOUT,
      timeout: this._jobTimeoutMs,
      ...(this._cfg.fetchVariables && this._cfg.fetchVariables.length > 0
        ? { fetchVariable: this._cfg.fetchVariables }
        : {}),
      ...(this._cfg.withLease ? { withLease: true } : {}),
      // Tenant scope: explicit tenantIds → CAMUNDA_TENANT_IDS → [CAMUNDA_DEFAULT_TENANT_ID].
      ...resolveWorkerTenantScope(this._cfg, (this._client as any).getConfig?.()),
    };
    const admission = this._authGate.admit(this._client.clock.now());
    if (!admission.ok) {
      this._scheduleNext(boundedAuthWait(admission.waitMs));
      return;
    }
    const ticket = admission;
    const isProbe = ticket.probe;
    this._log.debug(() => ['activation.request', { batchSize, authProbe: isProbe }]);
    let result: ActivatedJobResult[] = [];
    try {
      // A probe after a 401/403 first forces a credential refresh (OAuth re-fetches its
      // token; static strategies are a no-op), so a rotated credential is picked up.
      this._inFlightActivation = isProbe
        ? cancelableProbe(
            () => (this._client as any).forceAuthRefresh?.(),
            () => this._client.activateJobs(body) as any
          )
        : this._client.activateJobs(body);
      const activation = await this._inFlightActivation;
      this._inFlightActivation = null;
      // A successful poll (jobs or an empty long-poll) proves connectivity —
      // clear the failure streak so the next error starts backoff from the floor.
      this._consecutiveActivationErrors = 0;
      this._backpressureCeilingMs = 0;
      logAuthEdge(
        this._log,
        this._authGate.onSuccess(this._client.clock.now(), this._authCfg, ticket),
        {}
      );
      this._activation.onActivationSuccess();
      result = activation?.jobs || [];
      this._log.debug(() => ['activation.response', { jobs: result.length }]);
    } catch (e) {
      this._inFlightActivation = null;
      const status = activationErrorStatus(e);
      const authRejected = isAuthRejectionStatus(status);
      // Free the probe slot for outcomes that end the probe without a backoff
      // decision (stop, cancel, fatal); transient failures release it below with
      // a shared retry deadline, auth rejections via onRejected.
      if (
        this._stopped ||
        (!authRejected &&
          ((e as any)?.name === 'CancelSdkError' || isPresentWhenUnsupportedError(e)))
      )
        this._authGate.onOtherOutcome(ticket);
      if (this._stopped) return;
      // Suppress logging + backoff for intentional cancellation (user-initiated stop).
      if ((e as any)?.name === 'CancelSdkError') {
        this._log.debug('activation.cancelled');
        this._scheduleNext(this._cfg.pollIntervalMs);
        return;
      }
      // Terminal, non-retryable fault: the server returned a response shape that
      // cannot satisfy a requested dependent-presence contract (e.g. a lease was
      // requested against a server that predates the feature). Backing off and
      // retrying can never succeed — the same request yields the same unsupported
      // shape forever — so stop the worker instead of looping. Mirrors JobWorker
      // so the two implementations cannot drift.
      if (isPresentWhenUnsupportedError(e)) {
        this._log.error('activation.fatal', e);
        this.stop();
        return;
      }
      if (authRejected) {
        // 401/403: not fixed by polling sooner. Back off on the client-shared auth
        // window (one probe per window across workers) and log once per episode,
        // instead of the per-worker transient backoff below.
        const r = this._authGate.onRejected(
          this._client.clock.now(),
          status,
          ticket,
          this._authCfg,
          () => this._client.random.next()
        );
        logAuthEdge(this._log, r.logEdge, {
          status,
          authStrategy: (this._client as any).getConfig?.()?.auth?.strategy,
          attempt: r.attempt,
          retryInMs: r.waitMs,
        });
        this._log.debug(() => [
          'activation.auth.retry',
          { attempt: r.attempt, retryInMs: r.waitMs },
        ]);
        this._scheduleNext(boundedAuthWait(r.waitMs));
        return;
      }
      // A 429/503 that survived the HTTP retries feeds the activation AIMD (observe-only
      // under the LEGACY profile).
      this._activation.onActivationError(e);
      if (isActivationBackpressure(e)) {
        // Broker backpressure (429, or 503 RESOURCE_EXHAUSTED) is not a failed poll
        // (Ada decision activate.backpressure-pacing): hold the error streak and back off on
        // an independent clock (500 ms doubling to pollBackoffMaxMs, equal jitter, floored at
        // max(pollIntervalMs, 100 ms)); log at debug, not as activation.error.
        const bp = nextBackpressureDelay(this._backpressureCeilingMs, this._cfg, () =>
          this._client.random.next()
        );
        this._backpressureCeilingMs = bp.ceilingMs;
        const holdMs = bp.delayMs;
        this._authGate.onOtherOutcome(ticket, { now: this._client.clock.now(), retryInMs: holdMs });
        this._log.debug(() => [
          'activation.backpressure',
          { status, retryInMs: holdMs, errorStreak: this._consecutiveActivationErrors },
        ]);
        this._scheduleNext(holdMs);
        return;
      }
      this._consecutiveActivationErrors += 1;
      // nextActivationRetryDelayMs is the single source of truth shared with
      // JobWorker so the two implementations cannot drift. When backoff is
      // disabled (pollBackoffMinMs <= 0) it falls back to the normal poll interval
      // rather than 0, which would spin an even tighter retry loop than the old
      // behaviour — the opposite of what "disable" should mean.
      const delayMs = nextActivationRetryDelayMs(this._consecutiveActivationErrors, this._cfg, () =>
        this._client.random.next()
      );
      // A probe that failed transiently sets a shared retry deadline before freeing
      // the slot, so other workers cannot probe at once and bypass this backoff.
      this._authGate.onOtherOutcome(ticket, { now: this._client.clock.now(), retryInMs: delayMs });
      this._log.error('activation.error', e);
      this._log.debug(() => [
        'activation.retry',
        { attempt: this._consecutiveActivationErrors, retryInMs: delayMs },
      ]);
      this._scheduleNext(delayMs);
      return;
    }
    if (!result || result.length === 0) {
      this._scheduleNext(this._cfg.pollIntervalMs);
      return;
    }
    this._activation.reserve(result.length);
    this._scheduleNext(0);
    for (const raw of result) {
      this._handleJob(raw as ActivatedJobResult & Partial<EnrichedActivatedJob>);
    }
  }

  private _handleJob(raw: ActivatedJobResult & Partial<EnrichedActivatedJob>) {
    this._log.trace(() => [
      'job.handle',
      { jobKey: raw.jobKey, active: this._activation.inFlight, queued: this._jobQueue.length },
    ]);
    if (this._stopped) {
      this._log.trace(() => ['job.handle.stopped', { jobKey: raw.jobKey }]);
      this._decrementOnce();
      return;
    }
    let enriched: ActivatedJobResult & Partial<EnrichedActivatedJob>;
    // Preparing the job (schema validation, enrichment) must never strand its permit:
    // a throw here fails the job through the path that releases it.
    try {
      let variables: any = raw.variables;
      let headers: any = raw.customHeaders;
      if (this._cfg.validateSchemas) {
        if (this._cfg.inputSchema) {
          const parsed = this._cfg.inputSchema.safeParse(variables);
          if (!parsed.success) {
            this._log.warn(
              'job.validation.variables.failed',
              projectValidationFailure(parsed.error)
            );
            this._failValidation(raw as ActivatedJobResult, 'Invalid variables');
            return;
          }
          variables = parsed.data;
        }
        if (this._cfg.customHeadersSchema) {
          const parsed = this._cfg.customHeadersSchema.safeParse(headers);
          if (!parsed.success) {
            this._log.warn('job.validation.headers.failed', projectValidationFailure(parsed.error));
            this._failValidation(raw as ActivatedJobResult, 'Invalid custom headers');
            return;
          }
          headers = parsed.data;
        }
      }
      enriched = Object.assign(raw, { variables, customHeaders: headers });
    } catch (prepErr) {
      this._log.error('job.prepare.error', {
        jobKey: raw.jobKey,
        errorType: classifyDispatchError(prepErr),
      });
      this._failValidation(raw as ActivatedJobResult, 'Job could not be prepared for the handler');
      return;
    }
    const idle = this._pool.getIdleWorker();
    if (idle) {
      this._log.trace(() => ['job.handle.dispatch', { jobKey: raw.jobKey }]);
      this._dispatchToThread(idle, enriched);
    } else {
      this._log.trace(() => [
        'job.handle.queued',
        { jobKey: raw.jobKey, queueLen: this._jobQueue.length + 1 },
      ]);
      this._jobQueue.push({ raw: enriched });
    }
  }

  private async _failValidation(raw: ActivatedJobResult, msg: string) {
    try {
      await this._client.failJob(
        {
          jobKey: raw.jobKey,
          errorMessage: msg,
          // Fence the failure against a superseded activation when leased.
          ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
        },
        jobCommandCallOptions(raw, this._cfg.jobCommandRetry)
      );
    } catch (e) {
      this._log.error('job.fail.validation.error', e);
    } finally {
      this._decrementOnce();
    }
  }

  private _decrementOnce() {
    const was = this._activation.inFlight;
    this._releaseSlot();
    this._log.trace(() => ['job.active', { was, now: this._activation.inFlight }]);
  }

  /**
   * Free one activation slot through the kernel. When the worker was full and now has room
   * (kernel `wakePoller`), cut the capacity wait short and poll now instead of waiting out
   * `pollIntervalMs`.
   */
  private _releaseSlot() {
    const wake = this._activation.release(1);
    if (wake && !this._stopped && this._waitingForCapacity && this._pollWait) {
      this._waitingForCapacity = false;
      this._pollWait.abort();
      this._pollWait = null;
      this._scheduleNext(0);
    }
  }
}
