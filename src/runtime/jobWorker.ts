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
import { isPresentWhenUnsupportedError } from './errors';
import {
  type FalconWorkerTransportSelection,
  falconSelectionKey,
  selectWorkerTransport,
  type WorkerTransportKind,
  type WorkerTransportMode,
} from './falcon/selection';
import type { FalconTransport, JobFrame, Subscription } from './falcon/transport';
import {
  type EnrichedActivatedJob,
  enrichActivatedJob,
  finishCommandSettle,
  JOB_COMMAND_RETRY_OVERRIDE,
  jobCommandCallOptions,
  runTerminalAction,
  terminalActionIssued,
  terminalActionsSettled,
  terminalCommandSent,
  trackCommandSettle,
} from './jobActions';
import { autoFailBody, jobFailureOptionsOf } from './jobFailure';
import type { JobLeaseRegistry } from './jobLeaseRegistry';
import {
  DEFAULT_POLL_BACKOFF_MAX_MS,
  DEFAULT_POLL_BACKOFF_MIN_MS,
  isActivationBackpressure,
  nextActivationRetryDelayMs,
  nextBackpressureDelay,
} from './pollBackoff';
import { isJobCommandOperation, type JobCommandRetryConfig } from './retry';
import { classifyDispatchError, projectValidationFailure } from './validationLogging';
import { WorkerActivation, workerActivationObserveOnly } from './workerActivation';
import { stopWorkerGracefully } from './workerGracefulStop';
import { WorkerStartGate } from './workerStartGate';
import {
  outsideTenantScope,
  resolveWorkerTenantScope,
  type WorkerTenantScope,
} from './workerTenants';

type ActivatedJobResult = ActivateJobsResponses[200]['jobs'][number];

/** Unique receipt symbol returned by job action methods. */
// Unique symbol used as opaque receipt sentinel for completed job actions.
export const JobActionReceipt = 'JOB_ACTION_RECEIPT' as const;
export type JobActionReceipt = typeof JobActionReceipt;

export interface JobWorkerConfig<
  In extends z.ZodTypeAny = any,
  Out extends z.ZodTypeAny = any,
  Headers extends z.ZodTypeAny = any,
> extends AuthFailureBackoffWorkerConfig {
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
  /**
   * Your handler for an activated job.
   *
   * **`job.variables` are untrusted input.** They arrive from the Orchestration Cluster,
   * but their content is set by whoever started the process instance or wrote to it since
   * — a form, an API caller, an upstream service, a message payload. Treat every value as
   * attacker-controlled: validate it before using it in a query, a file path, a shell
   * command, a URL or a template.
   *
   * `job.customHeaders` are defined during modelling and reach you from the deployed
   * process model, so they are controlled by whoever deploys processes rather than by
   * whoever starts an instance — a narrower trust boundary, not an absent one.
   *
   * What the SDK does for you:
   *
   * - **JSON only.** Variables are deserialized as plain JSON. No constructor is invoked
   *   and no user class is instantiated from the payload — there is no mechanism here that
   *   can turn a payload into an arbitrary object.
   * - **No sharing between jobs.** Each activated job owns its own variables object;
   *   nothing is shared or mutated across concurrently running jobs.
   *
   * What it does *not* do:
   *
   * - **No size or depth limit.** The SDK enforces no limit of its own on a variable
   *   payload, in addition to whatever the cluster accepts.
   * - **No shape validation by default.** {@link validateSchemas} is `false` unless you
   *   set it; with it enabled and an {@link inputSchema} supplied, variables that do not
   *   match are rejected and the job is failed before your handler runs. That is the
   *   supported way to constrain the shape of what reaches this function.
   *
   * See the "Job variables are untrusted input" section of the README.
   */
  jobHandler: (job: Job<In, Headers>) => Promise<JobActionReceipt> | JobActionReceipt;
  /** Immediately start polling for work - default `true` */
  autoStart?: boolean;
  /** Concurrency limit — default `10`. Overridden by CAMUNDA_WORKER_MAX_CONCURRENT_JOBS env var. */
  maxParallelJobs?: number;
  /**
   * The request will be completed when at least one job is activated or after the requestTimeout.
   * If the requestTimeout = 0, the request will be completed after a default configured timeout in the broker.
   * To immediately complete the request when no job is activated set the requestTimeout to a negative value
   *
   */
  pollTimeoutMs?: number;
  /** Job activation timeout in ms — default `60000`. Overridden by CAMUNDA_WORKER_TIMEOUT env var. */
  jobTimeoutMs?: number;
  /** Zeebe job type */
  jobType: string;
  /** Optional list of variable names to fetch during activation */
  fetchVariables?: In extends z.ZodTypeAny ? Array<Extract<keyof z.infer<In>, string>> : string[];
  /**
   * Tenants this worker activates jobs for. Precedence: this field (when non-empty) →
   * `CAMUNDA_TENANT_IDS` (comma-separated) → `[CAMUNDA_DEFAULT_TENANT_ID]`.
   */
  tenantIds?: Array<TenantId | string>;
  /**
   * Tenant filtering strategy for activation. `PROVIDED` (server default) activates for
   * `tenantIds`; `ASSIGNED` activates for the tenants assigned to the authenticated
   * principal, and no `tenantIds` are sent.
   */
  tenantFilter?: TenantFilterEnum;
  /**
   * Activate jobs with a lease — default `false`.
   *
   * When `true`, each activated job is assigned a distinct, opaque lease token
   * (`ActivatedJobResult.jobLeaseToken`) that is automatically threaded back into the
   * fenced `complete` / `fail` / `error` commands. The lease fences those commands
   * against a superseded activation of the same job (e.g. after a timeout and
   * re-activation by another worker): a command carrying a stale token is rejected
   * rather than racing the newer activation. Once a job type is leased, it is served
   * only to leasing workers of that type, so a homogeneous fleet per job type is
   * recommended.
   *
   * Note: the marker-derived non-null `jobLeaseToken` projection applies to the
   * direct `activateJobs` client call; a worker `jobHandler` intentionally keeps
   * the base `Job<...>` shape (`jobLeaseToken` remains optional/nullable) because the
   * token is threaded back into fenced commands automatically — handlers do not
   * need to read it.
   *
   * Over Falcon (Nano), a leased worker streams only when the server advertises lease
   * support; otherwise it uses REST (`auto`) or fails to start (`falcon`).
   */
  withLease?: boolean;
  /**
   * Job-command retry rule for this worker; overrides the client config
   * (`jobCommandRetry` / `CAMUNDA_JOB_COMMAND_RETRY_*`). `unfencedFailAndError`:
   * `'off'` (default) or `'within-lease'`; `leaseMarginMs` default 2000. See the README
   * section "Job-command retries".
   */
  jobCommandRetry?: Partial<JobCommandRetryConfig>;
  /** @deprecated Not used; pacing handled by long polling + client backpressure. Present only for migration compatibility. */
  maxBackoffTimeMs?: number;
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
}

/**
 * Internal shape after constructor defaults are applied: the defaulted fields
 * become required so the class body needs no non-null assertions on them. The
 * constructor's spread literal is checked against this type, so adding a new
 * defaulted field here without a matching default in the spread is a compile error.
 */
type ResolvedJobWorkerConfig = JobWorkerConfig & {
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

type InferOrUnknown<T extends z.ZodTypeAny | undefined> = T extends z.ZodTypeAny
  ? z.infer<T>
  : Record<string, unknown>;

export type Job<
  In extends z.ZodTypeAny | undefined,
  Headers extends z.ZodTypeAny | undefined,
> = EnrichedActivatedJob & {
  variables: InferOrUnknown<In>;
  customHeaders: InferOrUnknown<Headers>;
};

let _workerCounter = 0;

const DEFAULT_LONGPOLL_TIMEOUT = 0;

export class JobWorker {
  private _client: CamundaClient;
  private _cfg: ResolvedJobWorkerConfig;
  private _maxParallelJobs: number;
  private _jobTimeoutMs: number;
  private _name: string;
  /** Kernel-backed activation slots and AIMD limit (see workerActivation.ts). */
  private _activation: WorkerActivation;
  /** Clock time before which this worker must not take jobs (startup jitter); see _remainingStartDelayMs. */
  private _startNotBefore = 0;
  /** Set when a REST-to-Falcon upgrade waits for an in-flight REST activation to settle. */
  private _falconStartDeferred = false;
  /** The pending poll wait is a capacity wait (the worker was full). */
  private _waitingForCapacity = false;
  /** Handler-error settlements running after their slot was released (awaited by stopGracefully). */
  private readonly _backgroundSettlements = new Set<Promise<unknown>>();
  /** Jobs whose terminal command the broker confirmed (kernel `countCompleted` outputs). */
  private _completedJobs = 0;
  private _stopped = false;
  private _pollWait: AbortController | null = null;
  private _inFlightActivation: any = null; // CancelablePromise-like
  /** Consecutive failed activation requests; drives the retry backoff, reset on success. */
  private _consecutiveActivationErrors = 0;
  /** Backpressure backoff ceiling (ms); 0 until backpressure, reset on any successful poll. */
  private _backpressureCeilingMs = 0;
  /** Client-shared 401/403 state: one probe per window across all of the client's workers. */
  private _authGate: AuthBackoffGate;
  private _authCfg: AuthBackoffConfig;
  private _authPolicyConflict = false;
  private _log: ReturnType<CamundaClient['logger']>;
  private _startGate: WorkerStartGate;
  /** Configuration key the active Falcon selection was made for. */
  private _falconKey: string | undefined;
  /** Transport this worker uses (see the `transport` getter). */
  private _transportKind: WorkerTransportKind = 'pending';
  private _falcon: FalconTransport | null = null;
  private _falconSub: Subscription | null = null;
  /** The open push stream's guard on the client's job-lease registry. */
  private _falconStream: ReturnType<JobLeaseRegistry['openStream']> | undefined;
  /** Client used for job commands: the REST client, or the Falcon command adapter. */
  private _commands: CamundaClient;
  /**
   * The command client and transport each pushed (Falcon) activation was delivered with.
   * Its commands and slot accounting stay bound to them even if the worker switches
   * transport or endpoint while the handler runs.
   */
  private readonly _falconJobs = new WeakMap<object, CamundaClient>();
  /** Falcon jobs whose handler (or validation failure path) has ended. */
  private readonly _handlerEnded = new WeakSet<object>();
  /** Falcon jobs whose command reached a final settle phase while the handler still ran. */
  private readonly _settledAwaitingHandler = new WeakSet<object>();
  /** Releases the hold each Falcon activation keeps on the socket it was delivered on. */
  private readonly _falconHolds = new WeakMap<object, () => void>();

  constructor(client: CamundaClient, cfg: JobWorkerConfig) {
    this._client = client;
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
    this._name = cfg.workerName || `worker-${cfg.jobType}-${++_workerCounter}`;
    this._log = this._client.logger().scope(`worker:${this._name}`);
    if (this._authPolicyConflict) {
      this._log.warn('worker.authBackoff.policyConflict', {
        message:
          'authFailureBackoff* settings differ from the client-level policy fixed by the first worker on this client; using the client-level policy',
        effective: this._authCfg,
      });
    }
    if (cfg.maxBackoffTimeMs !== undefined) {
      this._log.debug(() => [
        'worker.config.deprecated',
        { maxBackoffTimeMs: cfg.maxBackoffTimeMs },
      ]);
    }
    // The plain worker's transport (the HTTP client) is constructed synchronously,
    // so its readiness signal is already-resolved. The gate is still required: it
    // holds the first poll until after the tick in which the factory returns the
    // handle, and it makes start() idempotent across the whole worker lifetime.
    this._commands = client;
    const mode = workerTransportMode(client);
    if (mode === 'rest') this._transportKind = 'rest';
    // Read the mode when the gate runs, so configure() between construction and
    // start() (autoStart: false) is honoured; REST mode still skips any probe.
    this._startGate = new WorkerStartGate(
      () => {
        if (workerTransportMode(this._client) === 'rest') {
          this._transportKind = 'rest';
          return Promise.resolve();
        }
        this._transportKind = 'pending';
        return this._selectTransport();
      },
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
  /**
   * Number of jobs whose terminal command (complete, fail, error) this worker sent and the
   * broker confirmed. A command with an unknown outcome or a rejection is not counted.
   */
  get completedJobs() {
    return this._completedJobs;
  }
  get stopped() {
    return this._stopped;
  }
  /**
   * The transport this worker uses to receive jobs: `'rest'` (activateJobs long
   * polling) or `'falcon'` (jobs pushed over Nano's Falcon WebSocket protocol).
   * `'pending'` while `CAMUNDA_WORKER_TRANSPORT=auto|falcon` selection is in flight.
   *
   * @experimental Falcon (Nano) is experimental and for internal testing only. It may change or be removed in any release, without notice.
   */
  get transport(): WorkerTransportKind {
    return this._transportKind;
  }

  /** Resolve the client-wide transport selection (shared by all workers of the client). */
  private async _selectTransport(): Promise<void> {
    if (this._restOnlyReason()) {
      this._transportKind = 'rest';
      return;
    }
    // configure() may change the mode, endpoint, auth, TLS, tenant or validation settings
    // while selection is pending: re-check eligibility, then reselect until the selection
    // matches the configuration current when it resolves, so a stale Falcon selection never starts.
    let selection = await selectWorkerTransport(this._client as any);
    let leases = false;
    for (let i = 0; ; i++) {
      // stopAllWorkers()/stop() may run while a probe is pending: never create a new
      // selection (and socket) after shutdown.
      if (this._stopped) {
        this._transportKind = 'rest';
        return;
      }
      if (selection.kind === 'falcon' && this._restOnlyReason()) {
        this._transportKind = 'rest';
        return;
      }
      // Capture the configuration key before awaiting: configure() during the await can
      // leave both selections equal while the key moves on, so accept only when the key
      // is unchanged and the worker is still eligible after the await.
      const key = falconSelectionKey(this._client as any);
      const resolved = await selectWorkerTransport(this._client as any);
      if (this._stopped) {
        this._transportKind = 'rest';
        return;
      }
      if (resolved === selection && falconSelectionKey(this._client as any) === key) {
        if (selection.kind === 'falcon' && this._restOnlyReason()) {
          this._transportKind = 'rest';
          return;
        }
        if (selection.kind === 'falcon' && this._cfg.withLease) {
          // Leased activation over Falcon needs a server that advertises it: never send
          // `withLease` blind to an older Nano build, and never drop the requested fence.
          // Probe inside the loop: configure() during the probe makes its answer refer to an
          // obsolete endpoint, so reselect instead of interpreting it.
          leases = await selection.leaseSupport();
          if (this._stopped) {
            this._transportKind = 'rest';
            return;
          }
          if (falconSelectionKey(this._client as any) !== key) {
            if (i >= 4)
              throw new Error('falcon: configuration kept changing during transport selection');
            selection = await selectWorkerTransport(this._client as any);
            continue;
          }
        }
        this._falconKey = key;
        break;
      }
      if (i >= 4) throw new Error('falcon: configuration kept changing during transport selection');
      selection = resolved;
    }
    if (selection.kind === 'falcon' && this._cfg.withLease) {
      if (!leases) {
        if (workerTransportMode(this._client) === 'falcon') {
          throw new Error(
            `withLease: true needs a Nano server that supports leased activation over Falcon (advertised by \`nano.falconPath\` on /v2/topology), and this server does not advertise it (CAMUNDA_WORKER_TRANSPORT=falcon); upgrade the server, or use auto or rest`
          );
        }
        this._falconKey = undefined;
        this._transportKind = 'rest';
        this._log.info(() => [
          'worker.transport',
          { transport: 'rest', reason: 'withLease: server does not support leases over Falcon' },
        ]);
        return;
      }
    }
    if (selection.kind === 'falcon') {
      this._falcon = selection.transport;
      this._commands = selection.module.falconCommandClient(
        this._client,
        selection.transport,
        selection.restAddress
      );
      this._transportKind = 'falcon';
    } else {
      this._transportKind = 'rest';
      // auto: Falcon was advertised but the handshake failed. The selection re-probes it in
      // the background; move this worker to Falcon once it connects.
      const upgrade = selection.upgrade;
      const key = this._falconKey;
      if (upgrade) {
        void upgrade.then(
          async (sel) => {
            if (!sel) return;
            // A leased worker moves only to a server that supports leases over Falcon.
            if (this._cfg.withLease && !(await sel.leaseSupport())) return;
            this._upgradeToFalcon(sel, key);
          },
          () => {}
        );
      }
    }
    this._log.info(() => ['worker.transport', { transport: this._transportKind }]);
  }

  /** Move a REST worker (auto mode, after a failed Falcon handshake) to the re-probed socket. */
  private _upgradeToFalcon(selection: FalconWorkerTransportSelection, key: string | undefined) {
    if (this._stopped || this._transportKind !== 'rest' || this._falcon) return;
    if (workerTransportMode(this._client) !== 'auto') return;
    if (falconSelectionKey(this._client as any) !== key) return;
    let reason: string | undefined;
    try {
      reason = this._falconSettingsReason() ?? this._restOnlyReason();
    } catch {
      return;
    }
    if (reason !== undefined) return;
    // Stop scheduling REST polls; an activation already in flight finishes and its jobs are
    // handled (with their REST-bound commands), but it schedules no further poll.
    this._pollWait?.abort();
    this._pollWait = null;
    this._waitingForCapacity = false;
    this._falcon = selection.transport;
    this._falconKey = key;
    this._commands = selection.module.falconCommandClient(
      this._client,
      selection.transport,
      selection.restAddress
    );
    this._transportKind = 'falcon';
    this._log.info(() => ['worker.transport', { transport: 'falcon', reason: 'reprobe' }]);
    // Not started yet (autoStart: false): start() subscribes over Falcon later.
    if (!this._startGate.requested) return;
    // A REST activation still in flight may return jobs: subscribing now would let Falcon push
    // jobs against capacity those REST jobs are about to take. Subscribe once _poll() has
    // reserved them (see _startDeferredFalcon).
    if (this._inFlightActivation) this._falconStartDeferred = true;
    else void this._beginFalcon(this._remainingStartDelayMs());
  }

  /**
   * What is left of the startup jitter drawn at start(). An upgrade that aborts the REST jitter
   * wait must keep the rest of that delay, or it would bypass the configured job-load spreading.
   */
  private _remainingStartDelayMs(): number {
    return Math.max(0, this._startNotBefore - this._client.clock.now());
  }

  /** Start the Falcon subscription deferred by _upgradeToFalcon, after the REST poll settled. */
  private _startDeferredFalcon() {
    if (!this._falconStartDeferred) return;
    this._falconStartDeferred = false;
    if (this._stopped || !this._falcon) return;
    void this._beginFalcon(this._remainingStartDelayMs());
  }

  /** The activation tenant scope, read from the current client configuration. */
  private _tenantScope(): WorkerTenantScope {
    return resolveWorkerTenantScope(this._cfg, (this._client as any).getConfig?.());
  }

  /**
   * Settings that keep this worker on REST. Returns the reason (and logs it) for `auto`,
   * throws for forced `falcon`, or returns undefined when Falcon is allowed.
   */
  private _restOnlyReason(): string | undefined {
    // Pushed Falcon jobs never pass through the generated activateJobs response validation.
    // With response validation enabled, stay on REST (auto) or fail to start (forced falcon)
    // rather than silently skipping it. Fail closed on an unknown mode.
    const resMode = (this._client as any)._validation?.settings?.res;
    if (resMode !== undefined && resMode !== 'none') {
      if (workerTransportMode(this._client) === 'falcon') {
        throw new Error(
          `response validation (CAMUNDA_SDK_VALIDATION res:${resMode}) is not supported over Falcon (CAMUNDA_WORKER_TRANSPORT=falcon), which does not validate pushed jobs; use auto or rest, or res:none`
        );
      }
      this._log.info(() => ['worker.transport', { transport: 'rest', reason: 'validation' }]);
      return 'validation';
    }
    return undefined;
  }

  /**
   * Begin polling for jobs. Safe to call at any point: the request is buffered
   * until the transport is ready, and redundant calls (including an explicit
   * call on an `autoStart` worker) are dropped rather than starting a second
   * poll loop. Once the worker is stopped, `start()` is a no-op.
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
    this._startNotBefore = this._client.clock.now() + jitterMs;
    if (this._falcon) {
      void this._beginFalcon(jitterMs);
      return;
    }
    if (jitterMs > 0) {
      this._log.info(() => ['worker.start.jitter', { delayMs: jitterMs }]);
      this._scheduleNext(jitterMs);
    } else {
      this._scheduleNext(0);
    }
  }

  /** Subscribe to pushed jobs over Falcon. Falls back to REST polling if the subscribe fails. */
  private async _beginFalcon(jitterMs: number, alwaysYield = false) {
    const transport = this._falcon as FalconTransport;
    // A retry always waits on the clock, even for a 0ms delay, so repeated failures never
    // spin through microtasks and starve socket events, timers and stop().
    if (jitterMs > 0 || alwaysYield) {
      this._log.info(() => ['worker.start.jitter', { delayMs: jitterMs }]);
      const wait = new AbortController();
      this._pollWait = wait;
      try {
        await this._client.clock.sleep(jitterMs, wait.signal);
      } catch {
        return; // stopped during the jitter delay
      }
      if (this._pollWait === wait) this._pollWait = null;
    }
    // configure() may have moved this worker off Falcon (or changed eligibility) while it
    // waited: never subscribe with a stale transport.
    if (this._stopped || this._falcon !== transport) return;
    if (!this._falconStillEligible()) return;
    // Single-flight with REST: a REST activation still in flight (e.g. a reselection after
    // configure() during a deferred upgrade) may return jobs; subscribing now would let Falcon
    // push past capacity. _poll() starts the subscription once that activation settled.
    if (this._inFlightActivation) {
      this._falconStartDeferred = true;
      return;
    }
    const activation = this._activation;
    const sub: Subscription = {
      jobType: this._cfg.jobType,
      worker: this._name,
      // Read on every (re)subscribe: only grant the slots that are free.
      get credits() {
        return Math.max(0, activation.capacity - activation.inFlight);
      },
      timeoutMs: this._jobTimeoutMs,
      fetchVariables:
        this._cfg.fetchVariables && this._cfg.fetchVariables.length > 0
          ? [...this._cfg.fetchVariables]
          : null,
      ...(this._cfg.withLease ? { withLease: true } : {}),
      // Tenant scope, as REST activation resolves it; a configure() that changes it
      // re-subscribes (see _falconStillEligible), and a reconnect replays the current set.
      ...this._tenantScope(),
      onJob: (raw) => this._onFalconJob(raw),
    };
    this._falconSub = sub;
    // Rule 9 send gate: do not subscribe while an unfenced retry for this type is in flight.
    for (let w = this._client._leaseRegistry?.sendGateWait(this._cfg.jobType); w; ) {
      await w;
      if (this._falconSub !== sub || this._falcon !== transport) return; // superseded meanwhile
      w = this._client._leaseRegistry?.sendGateWait(this._cfg.jobType);
    }
    // A push stream is a permanently outstanding activation for its job type on the client's
    // job-lease registry, from before subscribe until it is closed (design rule 10).
    this._closeFalconStream();
    const stream = this._client._leaseRegistry?.openStream(this._cfg.jobType);
    this._falconStream = stream;
    try {
      await transport.subscribe(sub);
      if (this._falconSub !== sub || this._falcon !== transport) {
        // Superseded (stop() or a transport switch) while subscribing: drop the stale subscription.
        transport.unsubscribe(this._cfg.jobType, sub);
        return;
      }
      this._consecutiveActivationErrors = 0;
      this._backpressureCeilingMs = 0;
    } catch (e) {
      if (this._falconSub === sub) this._falconSub = null;
      if (this._falconStream === stream) this._closeFalconStream();
      if (this._stopped || this._falcon !== transport) return;
      if (workerTransportMode(this._client) === 'falcon') {
        // Explicit Falcon never falls back to REST. Retry the subscribe with the
        // activation backoff, so the worker is never left silently idle.
        this._consecutiveActivationErrors += 1;
        const delayMs = nextActivationRetryDelayMs(
          this._consecutiveActivationErrors,
          this._cfg,
          () => this._client.random.next()
        );
        this._log.error('worker.falcon.subscribeError', e);
        this._log.debug(() => [
          'worker.falcon.subscribeRetry',
          { attempt: this._consecutiveActivationErrors, retryInMs: delayMs },
        ]);
        void this._beginFalcon(delayMs, true);
        return;
      }
      this._log.warn('worker.falcon.subscribeError: falling back to REST polling', e);
      this._falcon = null;
      this._commands = this._client;
      this._transportKind = 'rest';
      this._scheduleNext(0);
    }
  }

  private _onFalconJob(raw: JobFrame) {
    // Register at frame receipt, before any filtering: a dropped frame is still an activation
    // the broker made for this client.
    const reg = this._client._leaseRegistry;
    if (reg && raw && typeof raw === 'object') reg.register(raw, this._falconStream?.attempt);
    // A job pushed after stop() is left to time out and be re-activated.
    if (this._stopped) return;
    // configure() may have enabled response validation since this worker subscribed. Recheck
    // before handing over a pushed job: it would bypass the validation, so leave it to time
    // out and be re-activated instead. (A tenant change re-subscribes with the new set.)
    if (!this._falconStillEligible()) return;
    // A job dispatched for the previous tenant scope can arrive after a re-subscription changed
    // it: never run it. Its credit belonged to the replaced subscription (the re-subscribe reset
    // the server's credits to the free slots), so none is returned. Left to time out.
    const sub = this._falconSub;
    if (
      sub &&
      outsideTenantScope(
        { tenantIds: sub.tenantIds as never, tenantFilter: sub.tenantFilter },
        raw.tenantId
      )
    ) {
      this._log.warn('worker.falcon.outOfTenantScope', {
        jobKey: raw.jobKey,
        tenantId: raw.tenantId,
      });
      return;
    }
    // The deprecated `leaseToken` alias (pre-8.10 name) is accepted as the token.
    const jobLeaseToken =
      raw.jobLeaseToken ?? (typeof raw.leaseToken === 'string' ? raw.leaseToken : undefined);
    if (this._cfg.withLease && (typeof jobLeaseToken !== 'string' || jobLeaseToken === '')) {
      // The subscription asked for a lease but the server pushed the job without one: never run
      // it unfenced. Leave it to time out and be re-activated.
      this._log.error('worker.falcon.missingLeaseToken', { jobKey: raw.jobKey });
      // The push consumed a server-side job credit that no slot settlement will return:
      // return it now (without freeing a local slot), or the worker can go idle for good.
      this._returnCredit();
      return;
    }
    // A push beyond capacity (duplicate or unexpected frame) must not bypass
    // maxParallelJobs: leave it unhandled to time out and be re-activated.
    if (this._activation.reserve(1) === 0) {
      this._log.warn('worker.falcon.overCapacity', { jobKey: raw.jobKey });
      return;
    }
    const commands = this._commands;
    const job = enrichActivatedJob(
      {
        ...raw,
        ...(jobLeaseToken != null ? { jobLeaseToken } : {}),
        variables: raw.variables ?? {},
        customHeaders: raw.customHeaders ?? {},
      } as unknown as ActivatedJobResult,
      this._commands,
      this._client.logger().scope(`job:${raw.jobKey}`),
      this._client.clock
    );
    this._falconJobs.set(job, commands);
    // Keep the delivering socket open until this activation settles, even if a reconfiguration
    // retires it meanwhile: its terminal command can only be sent there.
    if (this._falcon) this._falconHolds.set(job, this._falcon.hold());
    this._handleJob(job).catch((err) => {
      this._log.error('job.handler.unexpected', err);
    });
  }

  /**
   * Whether the active Falcon subscription still matches the current configuration. When it
   * no longer does, `auto` moves the worker to REST polling and forced `falcon` stops it.
   */
  private _falconStillEligible(): boolean {
    let reason: string | undefined;
    try {
      reason = this._falconSettingsReason() ?? this._restOnlyReason();
    } catch (e) {
      this._log.error('worker.falcon.reconfigured: stopping worker', e);
      this.stop();
      return false;
    }
    if (reason === undefined) {
      if (falconSelectionKey(this._client as any) === this._falconKey) {
        this._resubscribeOnTenantChange();
        return true;
      }
      // Endpoint, exact-address mode or credentials changed: the socket still talks to the old
      // server / identity. Reselect; jobs already running keep their bound command client.
      this._stopFalcon();
      this._falcon = null;
      this._falconKey = undefined;
      this._commands = this._client;
      this._transportKind = 'pending';
      this._selectTransport().then(
        () => {
          if (!this._stopped) this._beginPolling(0);
        },
        (e) => {
          this._log.error('worker.falcon.reselectError: stopping worker', e);
          this.stop();
        }
      );
      return false;
    }
    this._stopFalcon();
    this._falcon = null;
    this._falconKey = undefined;
    this._commands = this._client;
    this._transportKind = 'rest';
    this._scheduleNext(0);
    return false;
  }

  /**
   * configure() changed the resolved tenant scope (e.g. the default tenant) of a live Falcon
   * subscription: send the subscribe frame again with the new tenant set, on the same socket,
   * instead of stopping the worker. A reconnect replays the updated subscription.
   */
  private _resubscribeOnTenantChange(): void {
    const sub = this._falconSub;
    const transport = this._falcon;
    if (!sub || !transport) return;
    const scope = this._tenantScope();
    const same = (a?: readonly string[], b?: readonly string[]) =>
      (a ?? []).length === (b ?? []).length && (a ?? []).every((t, i) => t === b?.[i]);
    if (same(sub.tenantIds, scope.tenantIds) && sub.tenantFilter === scope.tenantFilter) return;
    sub.tenantIds = scope.tenantIds;
    sub.tenantFilter = scope.tenantFilter;
    this._log.info(() => [
      'worker.falcon.resubscribe',
      { reason: 'tenant', tenantIds: scope.tenantIds, tenantFilter: scope.tenantFilter },
    ]);
    // Identity-checked: a worker replaced by a newer same-type worker must not reclaim its
    // subscription, and a failed write keeps the registration (a reconnect replays it).
    try {
      transport.resendSubscription(sub);
    } catch (e) {
      this._log.warn('worker.falcon.resubscribeError', e);
    }
  }

  /**
   * Transport-mode and TLS settings checked at selection time. configure() can change them
   * after a worker subscribed: `rest` moves the worker to REST; custom TLS moves `auto` to
   * REST and stops forced `falcon` (the socket does not apply it).
   */
  private _falconSettingsReason(): string | undefined {
    const mode = workerTransportMode(this._client);
    if (mode !== 'auto' && mode !== 'falcon') return 'mode';
    // On Node the socket carries custom TLS via `ws` (a TLS change re-selects the transport);
    // a browser WebSocket cannot.
    if (
      (this._client as any).getConfig?.()?.mtls &&
      typeof (globalThis as any).process?.versions?.node !== 'string'
    ) {
      if (mode === 'falcon') {
        throw new Error(
          'falcon: custom TLS (mTLS / CA) settings are not supported by a browser WebSocket; set CAMUNDA_WORKER_TRANSPORT=rest or auto'
        );
      }
      return 'tls';
    }
    return undefined;
  }

  /**
   * @internal Called by the client after configure(): re-check an active Falcon subscription
   * at once, so an idle worker never stays on a stale subscription waiting for a pushed job.
   */
  _onClientReconfigured(): void {
    if (this._stopped || this._transportKind !== 'falcon' || !this._falcon) return;
    this._falconStillEligible();
  }

  /** The command client for a job: the one its Falcon activation was bound to, else the current one. */
  private _commandsFor(job: object): CamundaClient {
    return this._falconJobs.get(job) ?? this._commands;
  }

  private _stopFalcon() {
    if (this._falcon && this._falconSub) {
      this._falcon.unsubscribe(this._cfg.jobType, this._falconSub);
    }
    this._falconSub = null;
    this._closeFalconStream();
  }

  /** Close the lease-registry stream guard (raises `lost` for the type: undrained frames). */
  private _closeFalconStream() {
    const s = this._falconStream;
    this._falconStream = undefined;
    s?.close();
  }

  stop() {
    this._stopped = true;
    this._stopFalcon();
    this._pollWait?.abort();
    this._pollWait = null;
    if (this._inFlightActivation?.cancel) {
      try {
        this._inFlightActivation.cancel();
      } catch {
        /* ignore */
      }
    }
    this._log.info('worker.stop');
  }

  /**
   * Gracefully stop the worker: prevent new polls, allow any in-flight activation to finish
   * without cancellation, and wait for currently active jobs to drain (be acknowledged) up to waitUpToMs.
   * If timeout is reached, falls back to hard stop logic (cancels activation if still pending).
   */
  async stopGracefully(opts?: { waitUpToMs?: number; checkIntervalMs?: number }) {
    return stopWorkerGracefully(
      {
        haltPolling: () => {
          this._stopped = true;
          this._stopFalcon();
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
  }

  private _scheduleNext(delayMs: number) {
    if (this._stopped) return;
    // A Falcon worker receives pushed jobs: it never polls REST (see _upgradeToFalcon).
    if (this._falcon) return;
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
    // Single-flight: an activation is already pending (e.g. configure() moved the worker back
    // to REST during a deferred Falcon upgrade). Its settle path schedules the next poll, so a
    // second request here could only activate jobs past maxParallelJobs.
    if (this._inFlightActivation) return;
    // If at capacity, defer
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
      // API expects `fetchVariable`; map from config `fetchVariables`
      ...(this._cfg.fetchVariables && this._cfg.fetchVariables.length > 0
        ? { fetchVariable: this._cfg.fetchVariables }
        : {}),
      // Request a lease only when explicitly enabled; omitting the field keeps
      // the activation identical to a non-leasing worker.
      ...(this._cfg.withLease ? { withLease: true } : {}),
      // Tenant scope: explicit tenantIds → CAMUNDA_TENANT_IDS → [CAMUNDA_DEFAULT_TENANT_ID].
      ...this._tenantScope(),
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
      this._startDeferredFalcon();
      if (this._stopped) return; // Ignore errors after stop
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
      // shape forever — so stop the worker instead of looping. Surfacing it loudly
      // is the correct failure mode; a silent infinite backoff would mask a real
      // client/server version mismatch.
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
      // ThreadedJobWorker so the two implementations cannot drift. When backoff
      // is disabled (pollBackoffMinMs <= 0) it falls back to the normal poll
      // interval rather than 0, which would spin an even tighter retry loop than
      // the old behaviour — the opposite of what "disable" should mean.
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
      this._startDeferredFalcon();
      // No jobs – simply schedule next poll
      this._scheduleNext(this._cfg.pollIntervalMs);
      return;
    }
    this._activation.reserve(result.length);
    this._startDeferredFalcon();
    // Immediately schedule next poll (long polling already provided delay)
    this._scheduleNext(0);
    for (const raw of result) {
      this._handleJob(raw).catch((err) => {
        this._log.error('job.handler.unexpected', err);
      });
    }
  }

  private async _handleJob(raw: ActivatedJobResult & Partial<EnrichedActivatedJob>) {
    if (this._stopped) {
      this._releaseFalconHold(raw);
      this._decrementOnce();
      return;
    }
    this._trackSettle(raw);
    // Validation of input/custom headers
    let job: Job<any, any>;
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
            await this._failValidation(raw as ActivatedJobResult, 'Invalid variables');
            return;
          }
          variables = parsed.data;
        }
        if (this._cfg.customHeadersSchema) {
          const parsed = this._cfg.customHeadersSchema.safeParse(headers);
          if (!parsed.success) {
            this._log.warn('job.validation.headers.failed', projectValidationFailure(parsed.error));
            await this._failValidation(raw as ActivatedJobResult, 'Invalid custom headers');
            return;
          }
          headers = parsed.data;
        }
      }
      // Per-worker job-command retry override, applied by the job's own action methods.
      if (this._cfg.jobCommandRetry) {
        (raw as any)[JOB_COMMAND_RETRY_OVERRIDE] = this._cfg.jobCommandRetry;
      }
      // Mutate enriched job with validated data if present
      job = Object.assign(raw, { variables, customHeaders: headers }) as Job<any, any>;
    } catch (prepErr) {
      this._log.error('job.prepare.error', {
        jobKey: raw.jobKey,
        errorType: classifyDispatchError(prepErr),
      });
      await this._failValidation(
        raw as ActivatedJobResult,
        'Job could not be prepared for the handler'
      );
      return;
    }
    try {
      const receipt = await this._cfg.jobHandler(job);
      this._trackTerminalActions(job);
      if (!job.acknowledged) {
        this._log.warn('job.handler.noAction', { jobKey: raw.jobKey });
      }
      return receipt;
    } catch (e: any) {
      // Log the handler's error now, as the handler settles — never after a terminal
      // command it left in flight settles (that may take arbitrarily long).
      // A job command (complete/fail/error) issued by the handler failed: do not follow it
      // up with failJob when the outcome is unknown (the command may have been applied),
      // the job no longer exists, or the command was rejected — see
      // classifyJobCommandFailure.
      const cmd = classifyJobCommandFailure(e, raw.jobKey);
      if (cmd) {
        logJobCommandFailure(this._log, raw.jobKey, cmd, e);
        this._trackTerminalActions(job);
        return JobActionReceipt;
      }
      this._log.error('job.handler.error', e);
      // Read before _autoFail(), which creates the activation's ledger synchronously.
      const handlerIssuedAction = terminalActionIssued(job);
      const autoFail = this._autoFail(job, raw, e);
      if (handlerIssuedAction) {
        // The handler issued a terminal command before throwing. The automatic failJob
        // waits behind it in the activation's state machine, but a stalled request must
        // not hold this worker's slot: release it now (finally) and settle in the
        // background.
        const settling: Promise<unknown> = autoFail
          .catch((err) => this._log.error('job.handler.unexpected', err))
          .finally(() => this._backgroundSettlements.delete(settling));
        this._backgroundSettlements.add(settling);
        return JobActionReceipt;
      }
      await autoFail;
      return JobActionReceipt;
    } finally {
      this._releaseAfterTerminalActions(job);
    }
  }

  /**
   * Release the job's slot. On Falcon a freed slot returns a job credit, so a terminal
   * command the handler left in flight must settle first; otherwise the worker would be
   * granted another job while this one is still unacknowledged, exceeding maxParallelJobs.
   * Falcon acknowledgements are bounded (ack timeout), so this cannot hold the slot forever.
   */
  private _releaseAfterTerminalActions(job: Job<any, any>): void {
    this._markHandlerEnded(job);
    // Keyed on how the job was delivered, not the current transport: a Falcon job's slot
    // is held until the kernel releases it, even after the worker switched to REST.
    if (!this._falconJobs.has(job)) {
      // REST: a freed slot returns no job credit, so a stalled command must not hold it.
      this._releaseFalconHold(job);
      this._decrementOnce();
    }
    if (terminalActionIssued(job)) {
      // Finalize synchronously at the drain's stable-tail check: a `.finally()` would leave
      // a microtask gap in which a follow-up command (queued from a rejection's
      // continuation) could start, so `abandon` would be ignored while it is `sent`.
      void terminalActionsSettled(job, () => finishCommandSettle(job)).catch(() => {});
      return;
    }
    finishCommandSettle(job);
  }

  /**
   * Route this activation's job commands through the contract kernel's settle machine
   * (`Command_Settle`). A completion is counted only on its `countCompleted` output (a
   * confirmed ack, exactly once). A Falcon job's slot (which returns a job credit) is freed
   * only on its `releaseSlot` output: exactly once, when the command reaches a final phase
   * (confirmed, rejected, or outcome unknown — never resent) AND its handler has ended. A REST job's slot is freed
   * when its handler ends (see _releaseAfterTerminalActions).
   */
  private _trackSettle(job: object): void {
    const falcon = this._falconJobs.has(job);
    trackCommandSettle(job, falcon ? 'falcon' : 'rest', (out) => {
      if (out.countCompleted) this._completedJobs++;
      if (out.releaseSlot && falcon) {
        if (!this._handlerEnded.has(job)) {
          // The handler is still running: hold the slot until it ends.
          this._settledAwaitingHandler.add(job);
          return;
        }
        this._releaseFalconHold(job);
        this._decrementOnce();
      }
    });
  }

  /**
   * Release the hold a Falcon activation keeps on its delivering socket, at most once. Every
   * path that ends an activation (handler, validation failure, preparation error, stopped
   * worker) must call this, or a retired socket would stay open forever.
   */
  private _releaseFalconHold(job: object): void {
    const release = this._falconHolds.get(job);
    if (!release) return;
    this._falconHolds.delete(job);
    release();
  }

  /**
   * A handler may return (or throw) while a terminal command it started without awaiting
   * is still pending. Its slot is released, so track the activation's terminal actions as
   * background work: stopGracefully waits for them instead of abandoning them.
   */
  private _trackTerminalActions(job: Job<any, any>): void {
    if (!terminalActionIssued(job)) return;
    const settling: Promise<unknown> = terminalActionsSettled(job).finally(() =>
      this._backgroundSettlements.delete(settling)
    );
    this._backgroundSettlements.add(settling);
  }

  /**
   * The automatic failJob after a handler error. It runs through the activation's
   * terminal state machine as an automatic action: it is sent only if, in its own turn,
   * no terminal command has been sent for the activation (state `idle`) — so it never
   * follows a command the handler sent (applied, rejected with a response, or outcome
   * unknown), and a command proven unsent still gets it.
   */
  private async _autoFail(
    job: Job<any, any>,
    raw: ActivatedJobResult & Partial<EnrichedActivatedJob>,
    e: any
  ): Promise<void> {
    try {
      const outcome = await runTerminalAction(
        job,
        'fail',
        () =>
          this._commandsFor(raw).failJob(
            // A thrown JobFailureError carries its failure options (retries, backoff, variables).
            autoFailBody(raw, e?.message || 'Handler error', jobFailureOptionsOf(e)) as any,
            jobCommandCallOptions(raw, this._cfg.jobCommandRetry)
          ),
        { automatic: true }
      );
      if (outcome === 'skipped') {
        this._log.debug(() => [
          'job.autoFail.skipped: handler already sent a terminal command',
          { jobKey: raw.jobKey, command: terminalCommandSent(job) },
        ]);
      }
    } catch (failErr) {
      this._log.error('job.fail.error', failErr);
    }
  }

  private async _failValidation(raw: ActivatedJobResult, msg: string) {
    try {
      // Through the activation's terminal state machine, so the settle kernel sees the send
      // and its outcome (a confirmed failJob is final; it is not abandoned untouched).
      await runTerminalAction(raw, 'fail', () =>
        this._commandsFor(raw).failJob(
          {
            jobKey: raw.jobKey,
            errorMessage: msg,
            // Fence the failure against a superseded activation when leased.
            ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
          },
          jobCommandCallOptions(raw, this._cfg.jobCommandRetry)
        )
      );
    } catch (e) {
      this._log.error('job.fail.validation.error', e);
    } finally {
      if (!this._falconJobs.has(raw)) {
        this._releaseFalconHold(raw);
        this._decrementOnce();
      }
      this._markHandlerEnded(raw);
      finishCommandSettle(raw);
    }
  }

  /**
   * The handler (or the validation-failure path) has ended. A Falcon slot is freed only once
   * BOTH the handler has ended and the command reached a final settle phase; otherwise an
   * acked `await job.complete()` followed by more handler work would return a job credit
   * while the handler still runs, exceeding maxParallelJobs.
   */
  private _markHandlerEnded(job: object): void {
    this._handlerEnded.add(job);
    if (this._settledAwaitingHandler.has(job)) {
      this._settledAwaitingHandler.delete(job);
      this._releaseFalconHold(job);
      this._decrementOnce();
    }
  }

  private _decrementOnce() {
    this._releaseSlot();
  }

  /**
   * Free one activation slot through the kernel. When the worker was full and now has room
   * (kernel `wakePoller`), cut the capacity wait short and poll now instead of waiting out
   * `pollIntervalMs`.
   */
  private _releaseSlot() {
    const wake = this._activation.release(1);
    // Falcon: each freed slot returns one job credit, keeping demand at maxParallelJobs.
    this._returnCredit();
    if (wake && !this._stopped && this._waitingForCapacity && this._pollWait) {
      this._waitingForCapacity = false;
      this._pollWait.abort();
      this._pollWait = null;
      this._scheduleNext(0);
    }
  }

  /** Return one job credit to the active Falcon subscription (no-op on REST). */
  private _returnCredit() {
    if (this._falcon && this._falconSub && !this._stopped) {
      // A failed credit write must never escape slot cleanup: callers run this from detached
      // `.finally()` handlers, so a throw would be an unhandled rejection. Reconnect
      // recalculates the available credits, so logging is enough.
      try {
        this._falcon.grantCredits(this._cfg.jobType, 1);
      } catch (e) {
        this._log.warn('falcon.credit.grant.error', e);
      }
    }
  }
}

/**
 * Classify an error thrown out of a job handler that originated from a job command
 * (completeJob / failJob / throwJobError) for the job being handled. A job-command error is
 * never turned into a follow-up failJob for that job (issue #744):
 * - `'unknown'` — the command may have been applied (504, 502, 500, read timeout,
 *   reset after send), or its retries were exhausted. If the command was not applied the
 *   job times out and is re-activated.
 * - `'not-found'` — 404: the job was already completed, failed or timed out.
 * - `'rejected'` — any other job-command error (e.g. 400, a first-attempt 409, a cancel or
 *   request failure before send). The job times out and is re-activated.
 * Returns undefined for errors that did not come from a job command (handler errors), which
 * keep the existing failJob behaviour.
 *
 * When `currentJobKey` is given and the error records the job its command targeted, a
 * command for a different job (a handler for job A awaiting a command for job B) is not
 * classified: job A still gets the normal handler-failure path.
 */
export function classifyJobCommandFailure(
  e: any,
  currentJobKey?: unknown
): 'unknown' | 'not-found' | 'rejected' | undefined {
  if (!e || typeof e !== 'object' || !isJobCommandOperation(e.operationId)) return undefined;
  if (
    currentJobKey != null &&
    e.jobKey !== undefined &&
    e.jobKey !== null &&
    String(e.jobKey) !== String(currentJobKey)
  ) {
    return undefined;
  }
  if (e.status === 404) return 'not-found';
  // Retries exhausted (even on not-applied errors): the engine is unreachable, so a
  // follow-up failJob would fail the same way. The job times out and is re-activated.
  if (e.outcomeUnknown === true || e.retriesExhausted === true) return 'unknown';
  return 'rejected';
}

export function logJobCommandFailure(
  log: { warn: (...args: any[]) => void },
  jobKey: unknown,
  kind: 'unknown' | 'not-found' | 'rejected',
  e: any
): void {
  const info = {
    jobKey,
    operation: e?.operationId,
    status: e?.status,
    error: e?.message,
  };
  if (kind === 'rejected') {
    log.warn(
      `job.command.failed: job ${String(jobKey)}: ${String(e?.operationId)} failed; no failJob follows, the job will time out and be re-activated`,
      info
    );
  } else if (kind === 'not-found') {
    log.warn('job.command.notFound: job not found (already completed, failed or timed out)', info);
  } else {
    const attempts = typeof e?.attempts === 'number' ? e.attempts : 1;
    log.warn(
      `job.command.outcomeUnknown: job ${String(jobKey)}: ${String(e?.operationId)} outcome unknown after ${attempts} attempts; the job will time out and be re-activated`,
      { ...info, attempts }
    );
  }
}

/** The client's configured worker transport mode; `'rest'` for clients without the setting. */
function workerTransportMode(client: CamundaClient): WorkerTransportMode {
  const getConfig = (client as any)?.getConfig;
  if (typeof getConfig !== 'function') return 'rest';
  const t = getConfig.call(client)?.falcon?.transport;
  return t === 'auto' || t === 'falcon' ? t : 'rest';
}
