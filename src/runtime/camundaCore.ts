// Lightweight Camunda client core: configuration, auth, transport, validation, retry,
// backpressure, logging and clock. No operation methods.
//
// `CamundaClient` extends this class and adds the ~270 operation methods (each a
// one-line delegation to the standalone function in `src/gen/operations.gen.ts`),
// job workers and helpers. On its own, `CamundaCore` is the handle for the
// tree-shakeable per-operation functions exported from
// `@camunda8/orchestration-cluster-api/fn`:
//
//   const core = createCamundaCore();
//   const instance = await getProcessInstance(core, { processInstanceKey }, { consistency: { waitUpToMs: 0 } });
//
// Only the operations you import end up in your bundle.

import { createClient } from '../gen/client/client.gen';
import type { Client, Config } from '../gen/client/types.gen';
import {
  carryHttpDispatcher,
  configuredSecretsForRedaction,
  createAuthFacade,
  currentAccessTokenForRedaction,
  withHttpDispatcher,
} from './auth';
import { BackpressureManager } from './backpressure';
import { backgroundSleep, type Clock, createLiveClock } from './clock';
import type { EnvOverrides } from './configSchema';
import { normalizeError, toBackpressureSdkError, toOutcomeUnknownSdkError } from './errors';
import { setFalconAuthIdentity } from './falcon/selection';
import { installAuthInterceptor } from './installAuthInterceptor';
import {
  type ActivationHandle,
  activationOutcome,
  deadlineScheduler,
  JOB_LEASE_HANDLE,
  JobLeaseRegistry,
  LEASE_TRACKED_OPERATIONS,
  normalizeLeaseAddress,
} from './jobLeaseRegistry';
import { createLogger, type Logger, type LogLevel, type LogTransport } from './logger';
import { ProviderRedaction } from './providerRedaction';
import { liveRandom, type RandomSource } from './random';
import { evaluateSdkResponse } from './responseEvaluation';
import {
  defaultHttpClassifier,
  executeJobCommandWithRetry,
  executeWithHttpRetry,
  type HttpRetryPolicy,
  initiationClassifier,
  isCallerCancellation,
  isCreateOutcomeUnknown,
  isInitiatingOperation,
  isInitiationBackpressureStatus,
  isJobCommandOperation,
  isJobCommandOutcomeUnknown,
  isRequestNotSentError,
  JOB_COMMAND_NO_ACK_PROBE,
  JOB_COMMAND_PRIOR_ATTEMPT,
  type JobCommandLease,
  type JobCommandRetryConfig,
  type JobCommandRetryOptions,
  jobCommandHttpClassifier,
  unknownOutcomeClassifier,
} from './retry';
import { createRedactor, REDACTED, redactDeep } from './secretRedaction';
import {
  attemptMayHaveApplied,
  installSendTracking,
  isProvablyUnsent,
  markPreSend,
  trackSend,
  wasPreSendError,
} from './sendTracking';
import { createSupportLogger, type SupportLogger, writeSupportLogPreamble } from './supportLogger';
import { withCorrelation as _withCorrelation, getCorrelation, wrapFetch } from './telemetry';
import { markAdmittedFetch } from './transportPool';
import { type AuthHeadersHookContext, withUnauthorizedRetry } from './unauthorizedRetry';
import type { CamundaConfig } from './unifiedConfiguration';
import { hydrateConfig, wrapSecretOverrides } from './unifiedConfiguration';
import { withUserAgent } from './userAgent';
import { ValidationManager } from './validationManager';

/** Batch-completion polling (job-lease rule 6): first wait, backoff cap and total bound. */
const BATCH_POLL_INITIAL_MS = 1_000;
const BATCH_POLL_MAX_MS = 30_000;
const BATCH_POLL_MAX_TOTAL_MS = 60 * 60 * 1_000;

/** Rejects with a pre-send AbortError when the call was cancelled before its request was sent. */
function throwIfAbortedPreSend(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const err: any = new Error('The operation was aborted');
  err.name = 'AbortError';
  if (signal.reason !== undefined) err.cause = signal.reason;
  markPreSend(err);
  throw err;
}

/** Waits for `w`, or resolves early when `signal` aborts (the caller re-checks the signal). */
function abortableWait(w: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return w;
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    w.then(done, done);
  });
}

// Internal deep-freeze to make exposed config immutable for consumers.
function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj as any);
    for (const v of Object.values(obj as any)) {
      if (v && typeof v === 'object') deepFreeze(v as any);
    }
  }
  return obj;
}

// Input for constructing a CamundaCore (or CamundaClient). `config` takes strongly typed
// env-style overrides (CAMUNDA_* keys); the constructor hydrates them internally via
// hydrateConfig (single source of truth) — callers never handle a raw CamundaConfig.
/** A user-supplied source of auth headers, called once per request. See {@link CamundaOptions.authProvider}. */
export interface AuthProvider {
  getAuthHeaders(): Promise<Record<string, string>>;
}

export interface CamundaOptions {
  // Strongly typed env-style overrides (CAMUNDA_* keys). Optional.
  config?: EnvOverrides;
  /**
   * Job-command retry rule (explicit client config; wins over `config` and the environment):
   * - `unfencedFailAndError`: `'off'` (default) or `'within-lease'` — retry of failJob /
   *   throwJobError without a lease token after an unknown outcome
   *   (`CAMUNDA_JOB_COMMAND_RETRY_UNFENCED`).
   * - `leaseMarginMs`: stop `within-lease` retries this long before the job deadline
   *   (default 2000; `CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS`).
   *
   * Every activation this client receives is tracked in a client-wide job-lease registry:
   * once its timeout is changed through `updateJob` / `updateJobsBatchOperation` (by any
   * caller on this client), a newer activation of the same job arrives, or the client may
   * have missed an activation of its type, its unfenced fail/error commands are no longer
   * retried (see docs/design/job-lease-tracking.md).
   */
  jobCommandRetry?: Partial<JobCommandRetryConfig>;
  /**
   * Maximum age (ms) of a pending lease invalidation that cannot otherwise retire (an
   * unknown-outcome `updateJob` on a job never confirmed removed). After this long the entry
   * retires so the registry's `overflow` barrier can clear. **Opt-in; disabled by default**
   * (`Infinity`). Residual risk when enabled: an unknown-outcome update processed by the
   * server after the entry aged out can shorten the lease of a later activation that is no
   * longer retry-fenced. Must be a positive number (or `Infinity`).
   */
  jobLeaseMaxPendingAgeMs?: number;
  /**
   * Retry initiating calls (`createProcessInstance`, `createDeployment`, `publishMessage`,
   * `broadcastSignal`) on HTTP 429/503 with the normal HTTP retry backoff and budget
   * (`CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE`; wins over `config` and the environment).
   * Default `false`: such a call is sent once and raises a `BackpressureSdkError`.
   */
  retryInitiationBackpressure?: boolean;
  /**
   * Retry non-idempotent creates (`createProcessInstance`, `createDeployment`,
   * `publishMessage`, `broadcastSignal`) after an unknown outcome (HTTP 502/504, or a
   * transport error after the request was sent) with the normal HTTP retry backoff and
   * budget (`CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME`; wins over `config` and the environment).
   * A retry may apply the call twice. Default `false`: such a call is not retried and raises
   * an `OutcomeUnknownSdkError`.
   */
  retryUnknownOutcome?: boolean;
  /**
   * Transport-injection seam (public, stable API). When set, this function fully replaces the
   * network: every outbound HTTP request — generated operations, job-worker activation and job
   * commands, and the OAuth token exchange done by the auth interceptor — is sent through it, and
   * the global `fetch` is never called. This covers HTTP traffic only: with
   * `CAMUNDA_WORKER_TRANSPORT=auto` (when advertised) or `falcon`, workers use a WebSocket that
   * bypasses `fetch`; set `CAMUNDA_WORKER_TRANSPORT=rest` to keep worker traffic on it. SDK layers (User-Agent, mTLS dispatcher, telemetry) wrap
   * it, so it is always the innermost call. `configure()` preserves it unless a new `fetch` is
   * passed, which replaces it. Omit it to use the global `fetch`.
   */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /**
   * Bring-your-own authentication. When set, the SDK calls `authProvider.getAuthHeaders()`
   * before every HTTP request and adds each returned header that the request does not
   * already carry. The configured `CAMUNDA_AUTH_STRATEGY` (BASIC / BEARER / OAUTH / NONE) is
   * not used while a provider is set (its credentials are not required, and the hydrated
   * config reports `NONE`); mTLS settings still apply. Returned header values are redacted
   * from logs and telemetry.
   * Caching and refreshing credentials is the provider's job.
   *
   * While a provider is set:
   * - Redirects are refused: every request uses `redirect: 'error'` (same-origin too), because
   *   fetch forwards custom headers across origins. A redirecting gateway fails (no 3xx): client
   *   methods throw a `NetworkSdkError` whose `cause` is the fetch `TypeError`. The Falcon topology probe does the same when the provider returns
   *   headers other than `Authorization` (the worker then falls back to REST).
   * - `configure()` keeps the provider unless a new one is passed; it cannot be removed. Create a
   *   new client to return to `CAMUNDA_AUTH_STRATEGY`.
   * - The hydrated config reports `CAMUNDA_AUTH_STRATEGY` as `NONE`.
   * - An invalid returned header name or value rejects the request: client methods throw a
   *   `ValidationSdkError` ("authProvider returned an invalid header name or value; request
   *   refused") whose `cause` is a sanitized `TypeError` that has no cause of its own.
   * - Error bodies of non-2xx responses are rewritten: provider values are redacted, and the
   *   body may be reduced to Problem Details fields.
   */
  authProvider?: AuthProvider;
  // Provide a custom env map (mainly for tests). Defaults to process.env.
  env?: Record<string, string | undefined>;
  // Per-client logging options
  log?: { level?: LogLevel; transport?: LogTransport };
  // Telemetry (Phase 1)
  telemetry?: {
    hooks?: import('../runtime/telemetry').TelemetryHooks;
    correlation?: boolean;
    mirrorToLog?: boolean;
  };
  // If true (default), non-2xx HTTP responses throw instead of returning an error object.
  // Set to false to opt into non-throwing behavior.
  throwOnError?: boolean;
  // Optional injected SupportLogger (Node-only). If absent, auto-created when enabled via env/config.
  supportLogger?: SupportLogger;
  // Clock backing SDK-internal cadence (poll loops, backoff, decay). Inject a pinned clock
  // to drive those loops in tests without waiting for real time. Defaults to the live clock.
  // Liveness bounds — shutdown drains and request timeouts — deliberately do not use it.
  clock?: Clock;
  // Randomness behind SDK-internal jitter (retry and activation backoff, startup staggering).
  // Inject `createSeededRandom(seed)` alongside a test clock to make that cadence
  // reproducible as well as virtual. Defaults to the live, unseeded source.
  random?: RandomSource;
  /**
   * Explicit component discriminator for support diagnostics. Set only by SDK-internal
   * subclasses: `CamundaClientBase` passes `'CamundaClient'` so the construction log names
   * the real component even when a consumer subclasses the public `CamundaCore` (where
   * `new.target !== CamundaCore` alone could not distinguish core-subclass from client).
   * @internal
   */
  __camundaComponent?: 'CamundaCore' | 'CamundaClient';
}

// An unsendable payload is rejected before anything is sent: tagged pre-send, and with its
// operation id so a job command's failure is classified as a job-command error (never
// compensated with a failJob, issue #744).
function unsendable(message: string, operationId: string | undefined): TypeError {
  const err: any = new TypeError(message);
  if (operationId !== undefined) err.operationId = operationId;
  markPreSend(err);
  return err;
}

/**
 * Deep copy of an outgoing request payload, so the SDK owns what it sends and tracks.
 * The copy always serializes to the same JSON the original would (bigints as strings,
 * as the wire serializer sends them): `structuredClone` drops class prototypes (a
 * prototype `toJSON()`), so when its copy would serialize differently, or it rejects the
 * value (e.g. functions), the JSON wire form is used instead. A value JSON cannot encode
 * (a cycle, a BigInt-incompatible or wire-less value) is rejected here, before any wait:
 * returning it uncopied would leave caller-owned data in the request. Issue #1025.
 * @internal
 */
export function _snapshotPayload<T>(body: T, operationId?: string): T {
  if (body === null || typeof body !== 'object') return body;
  const toJson = (v: unknown) =>
    JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  let wire: string | undefined;
  try {
    wire = toJson(body);
  } catch (e) {
    throw unsendable(
      `Request payload cannot be serialized to JSON: ${e instanceof Error ? e.message : String(e)}`,
      operationId
    );
  }
  if (wire === undefined)
    throw unsendable('Request payload serializes to no JSON value', operationId);
  try {
    const copy = structuredClone(body);
    if (toJson(copy) === wire) return copy;
  } catch {
    /* fall through to the wire form */
  }
  return JSON.parse(wire) as T;
}

/**
 * Decide, per union variant, whether the body being sent accepts an optional
 * `tenantId` that the default tenant should be injected into. The generator
 * emits, per operation, the sorted list of required-property names for each
 * body variant that carries an optional top-level `tenantId`; a body matches
 * when it has no `tenantId` yet and contains every one of those properties.
 *
 * A required property counts only when it is an **own, defined** property of the
 * body: an explicit `undefined` (or `null`) discriminator such as
 * `{ processDefinitionKey: k, processDefinitionId: undefined }` must not match
 * the by-id variant, because JSON serialization drops the undefined field and
 * the wire payload is the by-key shape — whose schema (`additionalProperties:
 * false`) forbids the injected `tenantId`.
 *
 * This is what lets `suspendProcessDefinitions` / `resumeProcessDefinitions`
 * inject the default tenant on the by-id variant (optional `tenantId`) while
 * leaving the by-key variant (no `tenantId`) untouched — matching the Camunda
 * Java client. See issue #704.
 * @internal
 */
export function _bodyHasOptionalTenantIdVariant(
  body: unknown,
  variants: ReadonlyArray<readonly string[]>
): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const rec = body as Record<string, unknown>;
  if (rec.tenantId !== undefined && rec.tenantId !== null) return false;
  return variants.some((required) =>
    required.every((p) => Object.hasOwn(rec, p) && rec[p] !== undefined && rec[p] !== null)
  );
}

/**
 * Members of {@link CamundaCore} that the generated per-operation functions use.
 * @internal
 */
export interface OperationRuntime {
  readonly _config: Readonly<CamundaConfig>;
  readonly _log: Logger;
  readonly _validation: ValidationManager;
  readonly _client: Client;
  readonly _clock: Clock;
  readonly _random: RandomSource;
  _evaluateResponse(
    raw: any,
    opId: string,
    buildBackpressureError: (resp: any) => Error | undefined
  ): any;
  _invokeWithRetry<T>(
    op: () => Promise<T>,
    opts: {
      opId: string;
      exempt?: boolean;
      classify?: (e: any) => { retryable: boolean; reason: string };
      retryOverride?: Partial<HttpRetryPolicy> | false;
      /** Job commands: request body, caller signal and per-call retry options. */
      jobCommand?: { body?: any; signal?: AbortSignal; retry?: JobCommandRetryOptions };
      /** Lease-tracked operations: the operation input. */
      lease?: { input?: any; signal?: AbortSignal };
    }
  ): Promise<T>;
}

/** Map the structured `jobCommandRetry` client option onto its env-style override keys. */
function jobCommandRetryOverrides(opts: CamundaOptions): EnvOverrides {
  const j = opts.jobCommandRetry;
  const out: EnvOverrides = {};
  if (j?.unfencedFailAndError !== undefined) {
    out.CAMUNDA_JOB_COMMAND_RETRY_UNFENCED = j.unfencedFailAndError;
  }
  if (j?.leaseMarginMs !== undefined)
    out.CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS = j.leaseMarginMs;
  if (opts.retryInitiationBackpressure !== undefined) {
    out.CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE = opts.retryInitiationBackpressure;
  }
  if (opts.retryUnknownOutcome !== undefined) {
    out.CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME = opts.retryUnknownOutcome;
  }
  return out;
}

/** Create a {@link CamundaCore}: the lightweight handle for the per-operation functions. */
export function createCamundaCore(options?: CamundaOptions): CamundaCore {
  return new CamundaCore(options);
}

/**
 * Configuration, auth, transport, validation, retry and backpressure — without the
 * operation methods. Pass it to the functions exported from
 * `@camunda8/orchestration-cluster-api/fn`. A `CamundaClient` is also a `CamundaCore`.
 */
export class CamundaCore {
  protected _client: Client;
  protected _config: Readonly<CamundaConfig>;
  protected _auth: ReturnType<typeof createAuthFacade> = createAuthFacade({
    restAddress: '',
    auth: { strategy: 'NONE', basic: { username: '', password: '' } } as any,
    validation: { req: 'none', res: 'none', raw: 'req:none,res:none' } as any,
    oauth: { oauthUrl: '', timeoutMs: 0, retry: { max: 0, baseDelayMs: 0 } } as any,
    tokenAudience: '',
  } as any);
  /** ECMAScript-private so a stateful provider's cached credentials never surface via inspection/serialization. */
  #authProvider?: AuthProvider;
  /** Bumped when the provider object changes; part of the Falcon selection key. */
  #providerRevision = 0;
  /** Provider-credential redaction state; only consulted while an `authProvider` is set. */
  readonly #redaction = new ProviderRedaction(
    () => this._outputRedactor(),
    () => this._outputSecrets(),
    () => this.#authProvider !== undefined
  );
  #setProvider(p: AuthProvider | undefined): void {
    if (p === this.#authProvider) return;
    this.#authProvider = p;
    this.#providerRevision++;
    setFalconAuthIdentity(this, p ? `custom#${this.#providerRevision}` : undefined);
  }

  /** With a provider set, built-in strategy credentials are unused: hydrate as NONE so they are not required. */
  private static _providerOverrides<T extends object>(overrides: T, provider?: AuthProvider): T {
    return provider ? ({ ...overrides, CAMUNDA_AUTH_STRATEGY: 'NONE' } as T) : overrides;
  }
  protected _baseFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  protected _fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  protected _validation: ValidationManager = new ValidationManager({ req: 'none', res: 'none' });
  protected _log: Logger = createLogger();
  protected _bp: BackpressureManager;
  /** User telemetry hooks (`CamundaOptions.telemetry.hooks`), for HTTP retry events. */
  protected _telemetryHooks?: import('./telemetry').TelemetryHooks;
  protected _clock: Clock;
  protected _random: RandomSource;
  /**
   * Cluster-scoped job-lease registry (docs/design/job-lease-tracking.md). Replaced only when
   * `configure()` changes the normalized REST address (reset rule).
   * @internal
   */
  _leaseRegistry!: JobLeaseRegistry;
  private _jobLeaseMaxPendingAgeMs: number | undefined;
  private _leaseAddress?: string;
  /** Support logger (Node-only; no-op in browser). */
  protected _supportLogger: SupportLogger = new (class implements SupportLogger {
    log() {}
  })();
  /**
   * Stable delegating sink handed to `wrapFetch`. The wrapped fetch captures this object
   * once, but every `log()` forwards to the *current* `_supportLogger` — so a support
   * logger assigned (or injected) after fetch is wrapped still receives http end/error
   * events. Passing `_supportLogger` directly would permanently capture whatever instance
   * existed at wrap time (the initial no-op), silently dropping those events.
   */
  protected readonly _supportLogSink: SupportLogger = {
    log: (message, addTimestamp) => {
      const r = this._outputRedactor();
      const safe = redactDeep(message, r);
      this._supportLogger.log(
        (safe ?? REDACTED) as string | number | boolean | object,
        addTimestamp
      );
    },
  };

  #redactorCache?: {
    cfg: object;
    token: string | undefined;
    prov: readonly string[];
    fn: (t: string) => string;
  };
  /**
   * The secret set behind `_outputRedactor()`: configured credentials, the current access
   * token and known provider values. Telemetry snapshots it per request, so a token refreshed
   * while the request is pending stays redacted in its previews (#1013).
   */
  private _outputSecrets(): string[] {
    const token = currentAccessTokenForRedaction(this._auth);
    return [
      ...configuredSecretsForRedaction(this._config),
      ...(typeof token === 'string' && token ? [token] : []),
      ...this.#redaction.knownSecrets(),
    ].filter((x): x is string => typeof x === 'string' && x.length > 0);
  }
  /**
   * The redactor for every output sink (logger, support log): all configured credentials
   * (client secret, password, mTLS key + passphrase, id:secret pairs) plus the bearer token the
   * auth facade currently holds. Rebuilt only when the config or the token changes.
   */
  protected _outputRedactor(): (text: string) => string {
    try {
      const cfg = this._config as object;
      const token = currentAccessTokenForRedaction(this._auth);
      const c = this.#redactorCache;
      const prov = this.#redaction.knownSecrets();
      if (c && c.cfg === cfg && c.token === token && c.prov === prov) return c.fn;
      const fn = createRedactor([...configuredSecretsForRedaction(this._config), token, ...prov]);
      this.#redactorCache = { cfg, token, prov, fn };
      return fn;
    } catch {
      return () => REDACTED;
    }
  }

  // Internal fixed error mode for eventual consistency ('throw' | 'result'). Not user mutable after construction.
  protected readonly _errorMode: 'throw' | 'result';

  /**
   * The callers' own override maps, held off the instances entirely.
   *
   * The map holds raw credentials and is kept so `configure()` can re-hydrate from it. As
   * a property — even a non-enumerable one — it still reaches `util.inspect(client,
   * { showHidden: true })` and `console.log('%o', client)`, which enables `showHidden`,
   * so every secret the caller passed in would print despite the hydrated `config`
   * redacting them. Keyed off the instance in a WeakMap, it is not a property at all, so
   * no inspection mode can reach it, and it is collected with the client.
   */
  static readonly #overridesByInstance = new WeakMap<object, EnvOverrides>();

  /**
   * Plain methods, not an accessor: `util.inspect(client, { showHidden: true, getters: true })`
   * invokes accessors and would print the raw override map, whereas it never calls a method.
   */
  protected _getOverrides(): EnvOverrides {
    return CamundaCore.#overridesByInstance.get(this) ?? {};
  }
  protected _setOverrides(value: EnvOverrides): void {
    // Credentials are kept as `Secret`, never as plain strings, for the client's lifetime.
    CamundaCore.#overridesByInstance.set(this, wrapSecretOverrides(value));
  }

  /**
   * Whether the env source this client hydrates from (the injected `env`, else `process.env`)
   * permits trace-level telemetry auto-enablement: CAMUNDA_SDK_TELEMETRY_LOG absent or truthy.
   * Reading the same source as hydration keeps an injected `env` isolated from `process.env`.
   */
  private _telemetryLogEnvAllowsAuto(): boolean {
    return this._telemetryLogAllowsAuto;
  }
  /**
   * Only the derived flag is retained — never the injected env itself, which may hold raw
   * credentials that would otherwise surface via util.inspect(client) / console.log(client).
   */
  private _telemetryLogAllowsAuto = true;
  private static _computeTelemetryLogAllowsAuto(
    injected: Record<string, string | undefined> | undefined
  ): boolean {
    const env = injected ?? (typeof process === 'undefined' ? undefined : process.env);
    const v = env?.['CAMUNDA_SDK_TELEMETRY_LOG'];
    return v === undefined || /^(1|true|yes|on)$/i.test(v);
  }

  constructor(opts: CamundaOptions = {}) {
    this._telemetryLogAllowsAuto = CamundaCore._computeTelemetryLogAllowsAuto(opts.env);
    this._setOverrides({ ...(opts.config ?? {}), ...jobCommandRetryOverrides(opts) });
    this._clock = opts.clock ?? createLiveClock();
    this._random = opts.random ?? liveRandom;
    const { config } = hydrateConfig({
      overrides: CamundaCore._providerOverrides(this._getOverrides(), opts.authProvider),
      env: opts.env,
    });
    this._config = deepFreeze(config) as Readonly<CamundaConfig>;
    this._jobLeaseMaxPendingAgeMs = CamundaCore._validateMaxPendingAgeMs(
      opts.jobLeaseMaxPendingAgeMs
    );
    this._resetLeaseRegistryIfAddressChanged();
    // Initialize per-client logger
    this._log = createLogger({
      level: opts.log?.level || this._config.logLevel,
      transport: opts.log?.transport,
      redactor: () => this._outputRedactor(),
    });
    this._telemetryHooks = opts.telemetry?.hooks;
    this.#setProvider(opts.authProvider);
    const baseFetch = opts.fetch;
    this._baseFetch = baseFetch;
    // mTLS / custom CA reach the TLS handshake only as an undici dispatcher (issue #836).
    this._fetch = withUserAgent(
      withHttpDispatcher(this._config, baseFetch as any, this._log) as any,
      () => this._config.userAgent
    );
    // Single redaction boundary for credentials: every request through `_fetch` (SDK client
    // and Falcon's topology probe alike) is redacted here. It sits INSIDE the telemetry wrapper,
    // so hooks and log mirroring only ever see errors and bodies already redacted with one
    // redactor over the sent and current credentials (#1013).
    this._fetch = this.#redaction.wrapFetch(
      this._fetch ?? ((i: any, n: any) => fetch(i, n))
    ) as any;
    // Telemetry wrap (after logger & config known). Log mirroring is on when configured
    // (CAMUNDA_SDK_TELEMETRY_LOG) or, at trace/silly level, automatically unless that
    // variable was set to a disabling value. Explicit `telemetry` options only add hooks /
    // override switches; an unset `mirrorToLog` keeps this policy.
    const autoMirror = this._autoMirrorPolicy();
    if (opts.telemetry || autoMirror) {
      this._fetch = wrapFetch(this._fetch || (fetch as any), {
        hooks: opts.telemetry?.hooks,
        // Unset switches fall back to the configured (env) defaults, so passing only
        // `hooks` does not silently turn off CAMUNDA_SDK_TELEMETRY_LOG / _CORRELATION.
        correlation:
          (opts.telemetry?.correlation ?? this._config.telemetry?.correlation)
            ? () => getCorrelation()
            : undefined,
        logger: this._log,
        supportLogger: this._supportLogSink,
        knownSecrets: () => this._outputSecrets(),
        requestSecrets: (input) => this.#redaction.requestSecrets(input),
        mirrorToLog: opts.telemetry?.mirrorToLog ?? autoMirror,
      });
    }
    // Outermost: snapshot the secrets before telemetry hooks can rotate them (#1013).
    this._fetch = markAdmittedFetch(this.#redaction.captureFetch(this._fetch as any) as any);
    this._client = createClient({
      baseUrl: this._config.restAddress,
      fetch: this.#withUnauthorizedRetry(trackSend(this._fetch as any)) as any,
      throwOnError: opts.throwOnError !== false,
      // Carry exact-address mode through to the path-level-servers resolver injected into
      // sdk.gen.ts (issue #573), so it never strips a user-supplied /v2 suffix. Not part of
      // the hey-api Config shape, so it rides along as an extra field getConfig() preserves.
      restAddressExact: this._config.restAddressExact,
    } as Config & { restAddressExact?: boolean });
    // Unsafe diagnostic level warning
    if (this._log.level() === 'silly') {
      this._log.warn(
        'log.level.silly.enabled',
        'HTTP request and response bodies will be logged; this may leak sensitive information. Use only for local debugging.'
      );
    }
    const authedClient = this._client;
    installAuthInterceptor(
      authedClient,
      () => (this.#authProvider ? 'CUSTOM' : this._config.auth.strategy),
      () => this.#authHeaders(false),
      () => this._client === authedClient,
      (req, hdrs) => this.#redaction.recordRequest(req, hdrs)
    );
    // After the auth interceptor: it replaces the request (see installSendTracking).
    installSendTracking(this._client);
    this._auth = createAuthFacade(this._config, {
      fetch: this._fetch,
      logger: this._log,
      clock: this._clock,
      random: this._random,
      telemetryHooks: opts.telemetry?.hooks,
      correlationProvider:
        (opts.telemetry?.correlation ?? this._config.telemetry?.correlation)
          ? () => getCorrelation()
          : undefined,
    });
    this._validation.update(this._config.validation);
    this._validation.attachLogger(this._log);
    this._errorMode = (opts as any).errorMode === 'result' ? 'result' : 'throw';
    // Support logger initialization (after config hydration & before major components start emitting)
    // The built-in logger's preamble goes through the redacting sink (configured credentials can
    // also appear inside non-secret keys, e.g. an OAuth URL), never straight to the file.
    this._supportLogger = createSupportLogger(this._config, opts.supportLogger, {
      emitPreamble: false,
    });
    if (!opts.supportLogger) this.emitSupportLogPreamble();
    try {
      // Report the component actually constructed. The `__camundaComponent` discriminator is
      // authoritative: `CamundaCore` defaults to `'CamundaCore'` and `CamundaClientBase` passes
      // `'CamundaClient'`. An explicit marker (not `new.target`) is required because a consumer
      // may subclass the now-public `CamundaCore` — `new.target !== CamundaCore` for such a
      // subclass, so a `new.target`-based check would mislabel it "CamundaClient" in support
      // diagnostics even though it has no client operation surface. The marker is also immune to
      // minifiers renaming class identifiers and to test-transform (SSR) class re-instantiation.
      const component = opts.__camundaComponent ?? 'CamundaCore';
      this._supportLogSink.log(`${component} constructed`);
    } catch {
      /* ignore */
    }
    // Emit canonical support log preamble (idempotent; covers injected loggers)
    this.emitSupportLogPreamble();
    // Initialize global backpressure manager with tuned config
    this._bp = new BackpressureManager({
      logger: this._log.scope('bp'),
      random: this._random,
      now: () => this._clock.now(),
      sleep: (ms) => this._clock.sleep(ms),
      config: {
        enabled: this._config.backpressure.enabled,
        observeOnly: this._config.backpressure.observeOnly,
        // In observe-only or disabled modes we keep permitsMax null.
        initialMaxConcurrency:
          this._config.backpressure.enabled && !this._config.backpressure.observeOnly
            ? this._config.backpressure.initialMax || null
            : null,
        reduceFactor: this._config.backpressure.softFactor,
        severeReduceFactor: this._config.backpressure.severeFactor,
        recoveryIntervalMs: this._config.backpressure.recoveryIntervalMs,
        recoveryStep: this._config.backpressure.recoveryStep,
        decayQuietMs: this._config.backpressure.decayQuietMs,
        floorConcurrency: this._config.backpressure.floor,
        severeThreshold: this._config.backpressure.severeThreshold,
        maxWaiters: this._config.backpressure.maxWaiters,
        healthyRecoveryMultiplier: this._config.backpressure.healthyRecoveryMultiplier,
        unlimitedAfterHealthyMs: this._config.backpressure.unlimitedAfterHealthyMs,
      },
    });
    // Debug-level emission of redacted effective configuration (lazy)
    this._log.debug(() => {
      try {
        const last = (globalThis as any).__CAMUNDA_SDK_LAST_CONFIG;
        const redacted = last?.toRedactedObject ? last.toRedactedObject() : undefined;
        return redacted ? ['config.hydrated', { config: redacted }] : ['config.hydrated'];
      } catch {
        return ['config.hydrated'];
      }
    });
  }

  get config(): Readonly<CamundaConfig> {
    return this._config;
  }
  /**
   * Read-only snapshot of current hydrated configuration (do not mutate directly).
   * Use configure(...) to apply changes.
   */
  getConfig(): Readonly<CamundaConfig> {
    return this._config;
  }

  // Merge new overrides and re-hydrate.
  configure(next: CamundaOptions) {
    // Re-hydrate the CANDIDATE override map BEFORE committing anything: a hydration
    // failure (e.g. an invalid CAMUNDA_USER_AGENT, issue #693) must leave the client
    // fully on its previous configuration — neither config/fetch state nor the stored
    // overrides may change, or the rejected update would leak into later configure()
    // calls (r4626806581).
    // Normalise secret holders ONCE, before hydration: a foreign holder whose reveal()
    // returns a different value per read must yield the same credential in the active
    // config and in the retained overrides.
    // Validate before any state is committed, so a rejected value leaves the client unchanged.
    const maxPendingAgeMs = CamundaCore._validateMaxPendingAgeMs(next.jobLeaseMaxPendingAgeMs);
    const structured = jobCommandRetryOverrides(next);
    const merged = next.config || Object.keys(structured).length > 0;
    const candidate = merged
      ? wrapSecretOverrides({ ...this._getOverrides(), ...(next.config ?? {}), ...structured })
      : this._getOverrides();
    const { config } = hydrateConfig({
      overrides: CamundaCore._providerOverrides(candidate, next.authProvider ?? this.#authProvider),
      env: next.env,
    });
    if (merged) this._setOverrides(candidate);
    // Track the env source this hydration used so telemetry auto-enable reads the same one.
    this._telemetryLogAllowsAuto = CamundaCore._computeTelemetryLogAllowsAuto(next.env);
    const prevConfig = this._config;
    this._config = deepFreeze(config) as Readonly<CamundaConfig>;
    if (next.fetch) this._baseFetch = next.fetch;
    if (next.authProvider) this.#setProvider(next.authProvider);
    if (next.telemetry) this._telemetryHooks = next.telemetry.hooks;
    // Update logger level / transport if provided, else apply config log level. Done before the
    // mTLS dispatcher is built so its weak-key warning goes to the new logger settings.
    if (next.log?.level) this._log.setLevel(next.log.level);
    else this._log.setLevel(this._config.logLevel);
    if (next.log?.transport !== undefined) this._log.setTransport(next.log.transport);
    // Keep the client's one Agent when pool / TLS settings are unchanged (issue #1037). Runs after
    // the logger update so a TLS reread's failure or weak-key warning reaches the new settings.
    carryHttpDispatcher(prevConfig, this._config, this._log);
    if (maxPendingAgeMs !== undefined) {
      this._jobLeaseMaxPendingAgeMs = maxPendingAgeMs;
      // Same address: update the live registry in place, keeping its lease-safety state.
      this._leaseRegistry?.setMaxPendingAgeMs(maxPendingAgeMs);
    }
    this._resetLeaseRegistryIfAddressChanged();
    // Always wrap from the base fetch to avoid accumulating closure layers on repeated configure() calls.
    this._fetch = withUserAgent(
      withHttpDispatcher(this._config, this._baseFetch as any, this._log) as any,
      () => this._config.userAgent
    );
    // Single redaction boundary for credentials: every request through `_fetch` (SDK client
    // and Falcon's topology probe alike) is redacted here. It sits INSIDE the telemetry wrapper,
    // so hooks and log mirroring only ever see errors and bodies already redacted with one
    // redactor over the sent and current credentials (#1013).
    this._fetch = this.#redaction.wrapFetch(
      this._fetch ?? ((i: any, n: any) => fetch(i, n))
    ) as any;
    // Re-wrap fetch if telemetry present OR env auto telemetry toggled
    if (next.telemetry) {
      this._fetch = wrapFetch(this._fetch || (fetch as any), {
        hooks: next.telemetry.hooks,
        // Unset switches fall back to the configured (env) defaults, so passing only
        // `hooks` does not silently turn off CAMUNDA_SDK_TELEMETRY_LOG / _CORRELATION.
        correlation:
          (next.telemetry.correlation ?? this._config.telemetry?.correlation)
            ? () => getCorrelation()
            : undefined,
        logger: this._log,
        supportLogger: this._supportLogSink,
        knownSecrets: () => this._outputSecrets(),
        requestSecrets: (input) => this.#redaction.requestSecrets(input),
        mirrorToLog: next.telemetry.mirrorToLog ?? this._autoMirrorPolicy(),
      });
    } else if (this._autoMirrorPolicy()) {
      this._fetch = wrapFetch(this._fetch || (fetch as any), {
        hooks: undefined,
        correlation: this._config.telemetry?.correlation ? () => getCorrelation() : undefined,
        logger: this._log,
        supportLogger: this._supportLogSink,
        knownSecrets: () => this._outputSecrets(),
        requestSecrets: (input) => this.#redaction.requestSecrets(input),
        mirrorToLog: true,
      });
    }
    // Outermost: snapshot the secrets before telemetry hooks can rotate them (#1013).
    this._fetch = markAdmittedFetch(this.#redaction.captureFetch(this._fetch as any) as any);
    this._client = createClient({
      baseUrl: this._config.restAddress,
      fetch: this.#withUnauthorizedRetry(trackSend(this._fetch as any)) as any,
      throwOnError: next.throwOnError !== false,
      // See createClient() above: carry exact-address mode to the sdk.gen.ts resolver.
      restAddressExact: this._config.restAddressExact,
    } as Config & { restAddressExact?: boolean });
    const authedClient = this._client;
    installAuthInterceptor(
      authedClient,
      () => (this.#authProvider ? 'CUSTOM' : this._config.auth.strategy),
      () => this.#authHeaders(false),
      () => this._client === authedClient,
      (req, hdrs) => this.#redaction.recordRequest(req, hdrs)
    );
    installSendTracking(this._client);
    this._auth = createAuthFacade(this._config, {
      fetch: this._fetch,
      logger: this._log,
      clock: this._clock,
      random: this._random,
      telemetryHooks: next.telemetry?.hooks,
      correlationProvider:
        (next.telemetry?.correlation ?? this._config.telemetry?.correlation)
          ? () => getCorrelation()
          : undefined,
    });
    this._validation.update(this._config.validation);
    this._validation.attachLogger(this._log);
    // _errorMode intentionally not mutable post-construction.
    // Re-init support logger only if it was disabled and now enabled (avoid overwriting custom injected instance)
    if (!next.supportLogger && !('supportLogger' in next)) {
      // Auto-detect change in enable flag
      const shouldEnable = this._config.supportLog?.enabled;
      const previouslyEnabled = (this._supportLogger as any).enabled === true; // heuristic
      if (shouldEnable && !previouslyEnabled) {
        this._supportLogger = createSupportLogger(this._config, undefined, { emitPreamble: false });
        this.emitSupportLogPreamble();
        this._supportLogSink.log('Support logger enabled via reconfigure');
      }
    } else if (next.supportLogger) {
      this._supportLogger = next.supportLogger;
      this._supportLogSink.log('Support logger injected via reconfigure');
    }
    // Emit updated redacted configuration when debug enabled
    this._log.debug(() => {
      try {
        const last = (globalThis as any).__CAMUNDA_SDK_LAST_CONFIG;
        const redacted = last?.toRedactedObject ? last.toRedactedObject() : undefined;
        return redacted ? ['config.reconfigured', { config: redacted }] : ['config.reconfigured'];
      } catch {
        return ['config.reconfigured'];
      }
    });
  }

  // Auth helpers
  async getAuthHeaders(): Promise<Record<string, string>> {
    return this.#authHeaders(true);
  }
  /** `hold`: pin the values for a bounded time (direct callers; the interceptor pins per request). */
  async #authHeaders(hold: boolean): Promise<Record<string, string>> {
    if (this.#authProvider) {
      let hdrs: Record<string, string>;
      try {
        hdrs = await this.#authProvider.getAuthHeaders();
      } catch (e) {
        // A rejection may echo a previously returned credential: sanitize before it escapes.
        throw this.#redaction.redactError(e);
      }
      this.#redaction.recordLookup(hdrs, hold);
      return hdrs;
    }
    return this._auth.getAuthHeaders();
  }
  async forceAuthRefresh() {
    return this._auth.forceRefresh();
  }
  clearAuthCache(opts?: { disk?: boolean; memory?: boolean }) {
    this._auth.clearCache(opts);
  }
  /**
   * Register a hook that can modify the auth headers before each request.
   *
   * When a request carrying these headers is rejected with a `401`, the hooks are called
   * again with `{ reason: 'unauthorized' }` so the host can force a token refresh, and the
   * request is retried once with the new headers. A second `401` is returned to the caller.
   */
  onAuthHeaders(
    h: (
      headers: Record<string, string>,
      context?: AuthHeadersHookContext
    ) => Record<string, string> | Promise<Record<string, string>>
  ) {
    this._auth.registerHeadersHook(h);
  }

  #withUnauthorizedRetry(f: any) {
    // Bound to the fetch chain of the client being built: configure() replaces `_fetch`, so a
    // request of the superseded client is refused instead of receiving the new credentials.
    const own = this._fetch;
    return withUnauthorizedRetry(f, {
      enabled: () =>
        !this.#authProvider &&
        this._config.auth.strategy !== 'NONE' &&
        !!this._auth?.hasHeadersHooks?.(),
      isCurrent: () => this._fetch === own,
      refresh: (ctx, sentAuthorization) =>
        // Keep the rejected attempt's credential redacted while the hooks run: a hook that
        // rejects with it in its error must not leak it.
        this.#redaction.holdDuring({ Authorization: sentAuthorization }, async () => {
          try {
            return await this._auth.getAuthHeaders(ctx);
          } catch (e) {
            throw this.#redaction.redactError(e);
          }
        }),
      onRetryRequest: (req, hdrs) => this.#redaction.recordRequest(req, hdrs),
    });
  }

  /** @internal ValidationManager is internal; tests may reach via (client as any)._validation */
  /** Access a scoped logger (internal & future user emission). */
  logger(scope?: string) {
    return scope ? this._log.scope(scope) : this._log;
  }

  /** Internal accessor (read-only) for eventual consistency error mode. */
  getErrorMode(): 'throw' | 'result' {
    return this._errorMode;
  }

  /** Internal accessor for support logger (no public API commitment yet). */
  _getSupportLogger(): SupportLogger {
    return this._supportLogger;
  }

  /**
   * Emit the standard support log preamble & redacted configuration to the current support logger.
   * Safe to call multiple times; subsequent calls are ignored (idempotent).
   * Useful when a custom supportLogger was injected and you still want the canonical header & config dump.
   */
  emitSupportLogPreamble() {
    try {
      writeSupportLogPreamble(
        this._supportLogSink,
        this._config as CamundaConfig,
        this._supportLogger
      );
    } catch (e) {
      this._log.debug(() => ['supportLog.preamble.error', e]);
    }
  }

  // Run a function with a correlation ID (manual propagation phase 1)
  withCorrelation<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
    return _withCorrelation(id, fn);
  }

  private static _validateMaxPendingAgeMs(v: unknown): number | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || Number.isNaN(v) || v <= 0) {
      throw new TypeError(
        `jobLeaseMaxPendingAgeMs must be a positive number or Infinity, got ${String(v)}`
      );
    }
    return v;
  }

  /** Reset rule: a new registry only when the normalized cluster address changes. */
  private _resetLeaseRegistryIfAddressChanged(): void {
    const addr = normalizeLeaseAddress(String(this._config.restAddress ?? ''));
    if (this._leaseRegistry && this._leaseAddress === addr) return;
    this._leaseRegistry?.dispose();
    this._leaseAddress = addr;
    this._leaseRegistry = new JobLeaseRegistry({
      now: () => this._clock.now(),
      limits:
        this._jobLeaseMaxPendingAgeMs === undefined
          ? undefined
          : { maxPendingAgeMs: this._jobLeaseMaxPendingAgeMs },
      // The send-gate watchdog runs on the client's (injectable) clock.
      schedule: (ms, fn) => deadlineScheduler(this._clock)(ms, fn),
      onGateExpired: (jobKey, jobType, reason) =>
        this._log.warn('job.command.retry.gateExpired', {
          jobKey,
          jobType,
          reason,
          detail:
            'an unfenced retry with an unknown outcome may still apply to a later activation of this job; use lease-token (fenced) commands for that guarantee',
        }),
    });
  }

  /**
   * Wrap one HTTP attempt of a lease-tracked operation (see jobLeaseRegistry.ts): activation
   * attempts are tracked and their jobs registered at receipt; timeout updates invalidate
   * before send; batch timeout updates raise the client-wide barrier before send.
   */
  private _leaseTrackedAttempt<T>(
    opId: string,
    input: any,
    op: () => Promise<T>,
    signal?: AbortSignal
  ): () => Promise<T> {
    if (!LEASE_TRACKED_OPERATIONS.has(opId)) return op;
    // Bound to the registry of the endpoint the generated operation captured: a later
    // configure() must not redirect this call's gate waits or bookkeeping to another registry.
    const reg = this._leaseRegistry;
    // Lease metadata is snapshotted from the input once, like the request the generated
    // operation builds: a caller mutating `input` during a retry backoff must not redirect
    // the bookkeeping to another key or type than the one every attempt actually targets.
    const jobType = typeof input?.type === 'string' ? input.type : undefined;
    const jobKey = input?.jobKey;
    const changesTimeout = input?.changeset?.timeout != null;
    // "Not sent" needs positive evidence (a pre-send failure or a pre-send transport code): an
    // error raised after a response arrived (validation, enrichment) carries no send tag and
    // would otherwise look unsent.
    const outcomeOf = (e: unknown) =>
      activationOutcome(e, wasPreSendError(e) || (isProvablyUnsent(e) && isRequestNotSentError(e)));
    if (opId === 'activateJobs') {
      return async () => {
        // Rule 9 send gate: never send a poll for a type while an unfenced retry for it is in
        // flight. Re-checked after every wake; the activation begins synchronously after.
        // The wait is cancellable: a call cancelled before send rejects pre-send here, so it
        // never begins an activation (which would read the abort as an unknown outcome).
        for (let w = reg.sendGateWait(jobType); ; w = reg.sendGateWait(jobType)) {
          throwIfAbortedPreSend(signal);
          if (!w) break;
          await abortableWait(w, signal);
        }
        const attempt = reg.beginActivation(jobType);
        let outcome: 'ok' | 'not-applied' | 'unknown' = 'unknown';
        try {
          const data: any = await op();
          // A response without a jobs array (possible with response validation off) does not
          // establish which jobs were activated: leave the outcome unknown so `lost` is raised.
          if (!Array.isArray(data?.jobs)) return data;
          // Register every job in receipt order before the result reaches any caller.
          // Every item is registered; one that yields no handle (malformed, missing jobKey)
          // leaves an activated job unidentified, so the outcome stays unknown.
          let allRegistered = true;
          for (const job of data.jobs) {
            const h = job && typeof job === 'object' ? reg.register(job, attempt) : undefined;
            if (!h) allRegistered = false;
          }
          if (allRegistered) outcome = 'ok';
          return data;
        } catch (e) {
          outcome = outcomeOf(e);
          throw e;
        } finally {
          // A response whose processing threw is an unknown outcome: `lost` is raised before
          // the attempt leaves the outstanding table.
          reg.endActivation(attempt, outcome);
        }
      };
    }
    if (!changesTimeout) return op;
    if (opId === 'updateJob') {
      return async () => {
        const u = reg.beginUpdate(jobKey);
        try {
          const r = await op();
          reg.endUpdate(u, 'ok');
          return r;
        } catch (e) {
          reg.endUpdate(u, outcomeOf(e));
          throw e;
        }
      };
    }
    return async () => {
      const u = reg.beginBatch();
      try {
        const r: any = await op();
        const key = r?.batchOperationKey;
        reg.endUpdate(u, 'ok', key == null ? undefined : String(key));
        // Poll only a batch whose reason can still be lowered (not overflow/disposed).
        if (key != null && reg.isBatchLowerable(String(key))) {
          this._pollBatchCompletion(reg, String(key));
        }
        return r;
      } catch (e) {
        reg.endUpdate(u, outcomeOf(e));
        throw e;
      }
    };
  }

  /**
   * Rule 6 (docs/design/job-lease-tracking.md): poll a timeout-changing batch until the
   * registry confirms completion (its `batch:<key>` reason is lowered) or makes the reason
   * sticky (cancelled). Runs in the background on the client clock with capped backoff; stops
   * when the registry is disposed (reset rule) or after a bounded total wait, leaving the
   * reason up (fail closed). Poll errors (e.g. not yet visible in secondary storage) retry.
   */
  private _pollBatchCompletion(reg: JobLeaseRegistry, batchKey: string): void {
    const signal = reg.disposeSignal;
    const run = async () => {
      let delay = BATCH_POLL_INITIAL_MS;
      let waited = 0;
      while (
        !signal.aborted &&
        waited < BATCH_POLL_MAX_TOTAL_MS &&
        reg.isBatchLowerable(batchKey)
      ) {
        // Unreferenced on the live clock: polling must not keep a one-shot script alive.
        await backgroundSleep(this._clock, delay, signal);
        waited += delay;
        delay = Math.min(delay * 2, BATCH_POLL_MAX_MS);
        let status: unknown;
        try {
          status = await (this as any).getBatchOperation(
            { batchOperationKey: batchKey },
            { consistency: { waitUpToMs: 0 } }
          );
        } catch {
          continue;
        }
        if (reg.observeBatch(batchKey, status) !== 'pending') return;
      }
      if (!signal.aborted && reg.isBatchLowerable(batchKey)) {
        this._log.warn('job.lease.batchPollGaveUp', {
          batchOperationKey: batchKey,
          detail:
            'batch completion was not confirmed; unfenced job command retries stay disabled on this client',
        });
      }
    };
    run().catch(() => {});
  }

  /** Internal invocation helper to apply global backpressure gating + retry + normalization */
  public async _invokeWithRetry<T>(
    rawOp: () => Promise<T>,
    opts: {
      opId: string;
      exempt?: boolean;
      classify?: (e: any) => { retryable: boolean; reason: string };
      retryOverride?: Partial<HttpRetryPolicy> | false;
      /** Job commands: request body, caller signal and per-call retry options. */
      jobCommand?: { body?: any; signal?: AbortSignal; retry?: JobCommandRetryOptions };
      /** Lease-tracked operations: the operation input (see jobLeaseRegistry.ts). */
      lease?: { input?: any; signal?: AbortSignal };
    }
  ): Promise<T> {
    const { opId, exempt, classify, retryOverride } = opts;
    const op = opts.lease
      ? this._leaseTrackedAttempt(opId, opts.lease.input, rawOp, opts.lease.signal)
      : rawOp;
    if (isJobCommandOperation(opId) && !classify) {
      return this._invokeJobCommand(op, opts) as Promise<T>;
    }
    const policy: HttpRetryPolicy =
      retryOverride === false
        ? { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 }
        : retryOverride
          ? { ...this._config.httpRetry, ...retryOverride }
          : this._config.httpRetry;
    const jobCommand = isJobCommandOperation(opId);
    const initiating = isInitiatingOperation(opId);
    const retryBackpressure = this._config.initiationRetryBackpressure === true;
    const defaultClassify = jobCommand ? jobCommandHttpClassifier : defaultHttpClassifier;
    const retryUnknownOutcome = this._config.retryUnknownOutcome === true;
    // Initiating calls are the non-idempotent creates of the Ada retry machine (#87): no
    // retry after an unknown outcome unless opted in.
    const baseClassify =
      classify ??
      (initiating
        ? unknownOutcomeClassifier(
            initiationClassifier(defaultClassify, retryBackpressure),
            retryUnknownOutcome
          )
        : defaultClassify);
    let attempts = 0;
    const signal: AbortSignal | undefined = undefined; // placeholder if we later pass through
    // Initiating calls are admitted by the kernel transport pool only (issue #1071) and do
    // not wait on the HTTP gate, as in Ada (#85: only activation takes the gate). Their
    // 429/503 outcomes still feed the gate through the classifier.
    const gated = !exempt && !initiating;
    const permit = gated ? await this._bp.acquire(signal) : undefined;
    // An attempt that failed without an HTTP response after it may have been sent leaves the
    // operation's outcome unknown, even if a later retry is answered (e.g. 400/503): the
    // generic retry executor surfaces only the last error, so record it here.
    let earlierAttemptMayHaveApplied = false;
    // Error already fed to the backpressure gate by the classifier (avoid double counting).
    let recordedErr: unknown;
    try {
      const result = await executeWithHttpRetry(
        async () => {
          attempts++;
          try {
            return await op();
          } catch (attemptErr) {
            // Default-classified creates use the create classifier, so a broker rejection
            // (500 RESOURCE_EXHAUSTED) does not count as a possibly-applied attempt.
            if (
              initiating && !classify
                ? isCreateOutcomeUnknown(attemptErr)
                : attemptMayHaveApplied(attemptErr)
            )
              earlierAttemptMayHaveApplied = true;
            throw attemptErr;
          }
        },
        policy,
        this._log.scope(opId),
        (err) => {
          const decision = baseClassify(err) as any;
          // Initiating 429/503 are overload signals whether or not they will be retried
          // (fail-fast default), so feed them to the shared gate either way.
          if (
            (decision?.retryable && /backpressure|http-429/.test(decision.reason)) ||
            (initiating && isInitiationBackpressureStatus(err))
          ) {
            this._bp.recordBackpressure();
            recordedErr = err;
          }
          return decision;
        },
        (info) => this._emitHttpRetry(opId, info),
        this._clock,
        this._random
      );
      this._bp.recordHealthyHint();
      return result;
    } catch (e: any) {
      // Non-retryable or exhausted
      // The retry executor skips the classifier on the final (or only) attempt, so record
      // overload signals it never saw: any 429, and initiating 503s.
      if (
        e &&
        recordedErr !== e &&
        ((e as any).status === 429 || (initiating && isInitiationBackpressureStatus(e)))
      )
        this._bp.recordBackpressure();
      // Initiating call answered 429/503: typed backpressure error (fail fast by default, or
      // the opt-in retry budget was spent). An earlier attempt that may have been applied
      // makes the outcome unknown instead, which takes precedence.
      // A create whose outcome is unknown (this attempt, or an earlier one that may have
      // been applied): typed error, so callers can reconcile instead of resending (#1051).
      if (
        initiating &&
        !classify &&
        (isCreateOutcomeUnknown(e) || (earlierAttemptMayHaveApplied && !isCallerCancellation(e)))
      ) {
        throw toOutcomeUnknownSdkError(e, { opId, attempts });
      }
      if (initiating && !earlierAttemptMayHaveApplied && isInitiationBackpressureStatus(e)) {
        throw toBackpressureSdkError(e, {
          opId,
          attempts,
          exhausted: retryBackpressure && attempts >= policy.maxAttempts,
        });
      }
      const normalized = normalizeError(e, { opId });
      if (jobCommand && normalized && typeof normalized === 'object') {
        try {
          (normalized as any).operationId ??= opId;
          if (isJobCommandOutcomeUnknown(e)) (normalized as any).outcomeUnknown = true;
        } catch {
          /* frozen error object */
        }
      }
      if (earlierAttemptMayHaveApplied && normalized && typeof normalized === 'object') {
        try {
          (normalized as any).outcomeUnknown = true;
        } catch {
          /* frozen error object */
        }
      }
      throw normalized;
    } finally {
      if (gated) this._bp.release(permit);
    }
  }
  /**
   * The job-lease view of one job command: the activation handle it carries (from the job
   * object) or, for a bare `jobKey`, the conservative key-only resolution (design 3.4).
   */
  private _jobCommandLease(
    body: any,
    handle: ActivationHandle | undefined
  ): JobCommandLease & {
    release: () => void;
  } {
    if (handle && typeof handle === 'object' && handle.registry instanceof JobLeaseRegistry) {
      return {
        tracked: true,
        deadline: handle.deadlineMs,
        fenced: () => handle.registry.isRetryFenced(handle),
        mayRetryUnfenced: (now, margin) => handle.registry.mayRetryUnfenced(handle, now, margin),
        armSendGate: (cutoff) => handle.registry.armSendGate(handle.jobKey, handle.jobType, cutoff),
        release: () => handle.registry.release(handle),
      };
    }
    const jobKey = body?.jobKey;
    // Bound to the registry of the endpoint the command targets (captured with the request),
    // but resolved LIVE within it at every fence check: a key unseen when the command started
    // can be activated and invalidated during a backoff. A configure() that disposes the
    // issuing registry fails closed (fenced): its invalidations can no longer be observed.
    const reg = this._leaseRegistry;
    const live = () => (reg.disposed ? 'fenced' : reg.keyOnlyStatus(jobKey));
    return {
      // A never-seen key keeps today's proven-not-applied retries (compatibility path).
      get tracked() {
        return live() !== 'untracked';
      },
      fenced: () => live() === 'fenced',
      // A tracked bare key gates its latest registration's type (unknown type: every type).
      armSendGate: (cutoff) => reg.armSendGate(jobKey, reg.keyJobType(jobKey).jobType, cutoff),
      // Unknown-outcome retries need an activation-bound handle.
      mayRetryUnfenced: () => false,
      release: () => {},
    };
  }

  /** Job commands: lease-fencing retry rule (see executeJobCommandWithRetry). */
  private async _invokeJobCommand<T>(
    op: () => Promise<T>,
    opts: {
      opId: string;
      exempt?: boolean;
      retryOverride?: Partial<HttpRetryPolicy> | false;
      jobCommand?: { body?: any; signal?: AbortSignal; retry?: JobCommandRetryOptions };
    }
  ): Promise<T | undefined> {
    const { opId, exempt, retryOverride, jobCommand } = opts;
    const policy: HttpRetryPolicy =
      retryOverride === false
        ? { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 }
        : retryOverride
          ? { ...this._config.httpRetry, ...retryOverride }
          : this._config.httpRetry;
    const perCall = jobCommand?.retry ?? {};
    const settings = {
      unfencedFailAndError:
        perCall.unfencedFailAndError ?? this._config.jobCommandRetry.unfencedFailAndError,
      leaseMarginMs: perCall.leaseMarginMs ?? this._config.jobCommandRetry.leaseMarginMs,
    };
    const lease = this._jobCommandLease(jobCommand?.body, (perCall as any)[JOB_LEASE_HANDLE]);
    let settled = false;
    // Completion bookkeeping goes to the issuing registry: the activation's own for a handle,
    // else the one current when the command started (a later configure() may replace it).
    const handle = (perCall as any)[JOB_LEASE_HANDLE];
    const issuingRegistry: JobLeaseRegistry =
      handle && typeof handle === 'object' && handle.registry instanceof JobLeaseRegistry
        ? handle.registry
        : this._leaseRegistry;
    const permit = exempt ? undefined : await this._bp.acquire(undefined);
    try {
      const result = await executeJobCommandWithRetry(
        op,
        {
          opId,
          body: jobCommand?.body,
          signal: jobCommand?.signal,
          settings,
          deadline: perCall.deadline,
          lease,
          priorAttempt: (perCall as any)[JOB_COMMAND_PRIOR_ATTEMPT],
          onNoAck: () => {
            settled = true;
            (perCall as any)[JOB_COMMAND_NO_ACK_PROBE]?.();
          },
        },
        policy,
        {
          logger: this._log.scope(opId),
          clock: this._clock,
          random: this._random,
          onRetryable: (reason) => {
            if (/backpressure|http-429/.test(reason)) this._bp.recordBackpressure();
          },
          onRetry: (info) => this._emitHttpRetry(opId, info),
          retryDisabled: retryOverride === false,
        }
      );
      this._bp.recordHealthyHint();
      // The activation settled: a successful completeJob permanently removes the job.
      if (!settled && opId === 'completeJob')
        issuingRegistry.confirmRemoved(jobCommand?.body?.jobKey);
      lease.release();
      return result;
    } catch (e: any) {
      if (e && (e as any).status === 429) this._bp.recordBackpressure();
      const normalized = normalizeError(e, { opId });
      if (normalized && typeof normalized === 'object' && normalized !== e) {
        for (const k of ['operationId', 'attempts', 'outcomeUnknown', 'retriesExhausted']) {
          try {
            if (e?.[k] !== undefined && (normalized as any)[k] === undefined) {
              (normalized as any)[k] = e[k];
            }
          } catch {
            /* frozen error object */
          }
        }
      }
      try {
        (normalized as any).operationId ??= opId;
      } catch {
        /* frozen error object */
      }
      throw normalized;
    } finally {
      if (!exempt) this._bp.release(permit);
    }
  }
  /**
   * HTTP log mirroring policy shared by the constructor and `configure()`: on when
   * CAMUNDA_SDK_TELEMETRY_LOG is enabled, or automatically at trace/silly level unless
   * that variable was explicitly set to a disabling value (override or env).
   */
  private _autoMirrorPolicy(): boolean {
    if (this._config.telemetry?.log) return true;
    if (!/^(trace|silly)$/.test(this._log.level())) return false;
    if ((this._getOverrides() as any)['CAMUNDA_SDK_TELEMETRY_LOG'] !== undefined) return false;
    // Read the env source the last hydration used (constructor or configure()), not process.env.
    return this._telemetryLogEnvAllowsAuto();
  }

  /** Report one scheduled HTTP retry to the user's `telemetry.hooks.retry`. Never throws. */
  private _emitHttpRetry(
    opId: string,
    info: { attempt: number; nextDelayMs: number; reason: string }
  ): void {
    const hook = this._telemetryHooks?.retry;
    if (!hook) return;
    try {
      hook({
        type: 'retry',
        // biome-ignore lint/plugin: telemetry event timestamp is wall-clock by definition (matches wrapFetch events)
        ts: Date.now(),
        attempt: info.attempt,
        nextDelayMs: info.nextDelayMs,
        reason: info.reason,
        domain: 'http',
        operationId: opId,
      });
    } catch {
      /* a throwing hook must not break the call */
    }
  }
  /** Shared evaluation for raw transport responses (throwOnError:false) */
  protected _evaluateResponse(
    raw: any,
    opId: string,
    buildBackpressureError: (resp: any) => Error | undefined
  ) {
    return evaluateSdkResponse(raw, { opId, buildBackpressureError });
  }
  /** Clock backing SDK-internal cadence. The injected one when supplied, else the live clock. */
  get clock(): Clock {
    return this._clock;
  }
  /** Randomness behind SDK-internal jitter. The injected source when supplied, else the live one. */
  get random(): RandomSource {
    return this._random;
  }
  /** Public accessor for current backpressure adaptive limiter state (stable) */
  getBackpressureState() {
    try {
      return this._bp.getState();
    } catch (e) {
      this._log.error('Error retrieving backpressure state', e);
      return {
        severity: 'healthy',
        permitsMax: null,
        permitsCurrent: 0,
        consecutive: 0,
        waiters: 0,
      };
    }
  }
}
