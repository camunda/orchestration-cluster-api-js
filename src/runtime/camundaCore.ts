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
  configuredSecretsForRedaction,
  createAuthFacade,
  currentAccessTokenForRedaction,
  withMtlsDispatcher,
} from './auth';
import { BackpressureManager } from './backpressure';
import { type Clock, createLiveClock } from './clock';
import type { EnvOverrides } from './configSchema';
import { normalizeError, toBackpressureSdkError } from './errors';
import { setFalconAuthIdentity } from './falcon/selection';
import { installAuthInterceptor } from './installAuthInterceptor';
import { createLogger, type Logger, type LogLevel, type LogTransport } from './logger';
import { liveRandom, type RandomSource } from './random';
import { evaluateSdkResponse } from './responseEvaluation';
import {
  defaultHttpClassifier,
  executeJobCommandWithRetry,
  executeWithHttpRetry,
  type HttpRetryPolicy,
  initiationClassifier,
  isInitiatingOperation,
  isInitiationBackpressureStatus,
  isJobCommandOperation,
  isJobCommandOutcomeUnknown,
  JOB_COMMAND_NO_ACK_PROBE,
  JOB_COMMAND_PRIOR_ATTEMPT,
  JOB_DEADLINE_STALE_PROBE,
  type JobCommandRetryConfig,
  type JobCommandRetryOptions,
  jobCommandHttpClassifier,
} from './retry';
import { createRedactor, MIN_REDACT_INPUT, REDACTED, redactDeep } from './secretRedaction';
import { attemptMayHaveApplied, installSendTracking, trackSend } from './sendTracking';
import { createSupportLogger, type SupportLogger, writeSupportLogPreamble } from './supportLogger';
import { withCorrelation as _withCorrelation, getCorrelation, wrapFetch } from './telemetry';
import type { CamundaConfig } from './unifiedConfiguration';
import { hydrateConfig, wrapSecretOverrides } from './unifiedConfiguration';
import { withUserAgent } from './userAgent';
import { ValidationManager } from './validationManager';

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
   * `within-lease` is bounded by the activation's original deadline only. A timeout
   * shortened through `updateJob` / `updateJobsBatchOperation` is not tracked (see
   * https://github.com/camunda/orchestration-cluster-api-js/issues/940).
   */
  jobCommandRetry?: Partial<JobCommandRetryConfig>;
  /**
   * Retry initiating calls (`createProcessInstance`, `createDeployment`, `publishMessage`,
   * `broadcastSignal`) on HTTP 429/503 with the normal HTTP retry backoff and budget
   * (`CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE`; wins over `config` and the environment).
   * Default `false`: such a call is sent once and raises a `BackpressureSdkError`.
   */
  retryInitiationBackpressure?: boolean;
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
  /**
   * Header values the auth provider returned recently: a bounded window of the most recent
   * distinct values (raw and HTTP-whitespace-trimmed, since `Headers.set()` trims), so values
   * from concurrent in-flight requests stay redacted. Replaced, never mutated, so identity
   * changes invalidate the redactor cache.
   */
  #providerSecrets: readonly string[] = [];
  static readonly #PROVIDER_SECRET_WINDOW = 64;
  /** Values of the most recent direct `getAuthHeaders()` lookups, pinned (bounded). */
  #heldLookups: string[][] = [];
  static readonly #HELD_LOOKUPS = 8;
  /** Provider values pinned by in-flight requests (refcounted), so window eviction cannot unredact them. */
  #pinnedSecrets = new Map<string, number>();
  /** Secrets of each provider-authenticated request, released when its fetch settles. */
  #requestSecrets = new WeakMap<object, string[]>();
  /** Bumped when the provider object changes; part of the Falcon selection key. */
  #providerRevision = 0;
  #knownCache?: { base: readonly string[]; pins: number; list: readonly string[] };
  #pinVersion = 0;
  /** Window values plus every value pinned by an in-flight request. Identity-stable while unchanged. */
  #knownProviderSecrets(): readonly string[] {
    const base = this.#providerSecrets;
    if (this.#pinnedSecrets.size === 0) return base;
    const c = this.#knownCache;
    if (c && c.base === base && c.pins === this.#pinVersion) return c.list;
    const extra = [...this.#pinnedSecrets.keys()].filter((k) => !base.includes(k));
    const list = extra.length ? [...base, ...extra] : base;
    this.#knownCache = { base, pins: this.#pinVersion, list };
    return list;
  }
  #setProvider(p: AuthProvider | undefined): void {
    if (p === this.#authProvider) return;
    this.#authProvider = p;
    this.#providerRevision++;
    setFalconAuthIdentity(this, p ? `custom#${this.#providerRevision}` : undefined);
  }
  /** Values to redact for one provider header value: raw, trimmed, scheme payload, decoded Basic parts. */
  static #secretVariants(v: string): string[] {
    const out: string[] = [];
    const add = (x: string | undefined) => {
      if (x && x.length > 0 && !out.includes(x)) out.push(x);
    };
    add(v);
    const t = v.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
    add(t);
    const m = /^([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*)[ \t]+(\S.*)$/.exec(t);
    if (m) {
      const payload = m[2].replace(/[\t ]+$/, '');
      add(payload);
      if (m[1].toLowerCase() === 'basic') {
        try {
          const decoded = atob(payload);
          add(decoded);
          const i = decoded.indexOf(':');
          if (i >= 0) {
            add(decoded.slice(0, i));
            add(decoded.slice(i + 1));
          }
        } catch {
          /* not base64 */
        }
      }
    }
    return out;
  }
  /** Fetch wrapper (outermost) releasing a request's pinned provider secrets once it settles. */
  #pinningFetch(inner: (input: any, init?: any) => Promise<Response>) {
    return async (input: any, init?: any) => {
      // The auth interceptor only records a request's provider values; they are pinned here,
      // when the request actually reaches the transport, and released when it settles. A
      // request rejected in between (a retry stopped at its lease cutoff, a cancelled retry)
      // never pins, so nothing outlives it.
      let pinned = input && typeof input === 'object' ? this.#requestSecrets.get(input) : undefined;
      if (pinned) this.#requestSecrets.delete(input);
      // Requests that bypass the auth interceptor (Falcon's topology probe through
      // `client._fetch`) carry provider headers too: pin the known provider values they hold.
      if (!pinned && this.#authProvider) {
        const vals = this.#providerValuesIn(input, init);
        if (vals.length) pinned = vals;
      }
      if (pinned) this.#acquirePins(pinned);
      try {
        if (!pinned) return await inner(input, init);
        // Redact everything derived from this request while its values are still pinned:
        // after release, window eviction could leave an echoed credential unredacted in a
        // transport error or an error body that is parsed and logged later.
        let res: Response;
        try {
          res = await inner(input, init);
        } catch (e) {
          throw CamundaCore.#redactErrorChain(e, this._outputRedactor());
        }
        if (res.ok || !res.body) return res;
        const headers = new Headers(res.headers);
        headers.delete('content-length'); // body length changes with redaction
        headers.delete('content-encoding'); // text() already decoded it
        // Capture the redactor while the values are pinned; it alone keeps them, and only as
        // long as this response body is unread.
        let r: ((t: string) => string) | undefined = this._outputRedactor();
        const resInit = { status: res.status, statusText: r(res.statusText), headers };
        // Return the status now and redact the body lazily: buffering it first would hide a
        // 429/503 (proof of not-applied) from send tracking until the body finished, so a
        // cancel while the body is pending would wrongly report an unknown outcome.
        // Read through an explicit reader so cancel() can abort a pending read: once text()
        // locks the body, body.cancel() rejects and the stalled read (and r) would stay alive.
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined = res.body.getReader();
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(c) {
              const rd = reader as ReadableStreamDefaultReader<Uint8Array>;
              const red = r as (t: string) => string;
              try {
                const dec = new TextDecoder();
                let raw = '';
                for (;;) {
                  const { done, value } = await rd.read();
                  if (done) break;
                  raw += dec.decode(value, { stream: true });
                }
                raw += dec.decode();
                if (reader === undefined) return; // cancelled while reading
                c.enqueue(new TextEncoder().encode(CamundaCore.#redactBody(raw, red)));
                c.close();
              } catch (e) {
                // Keep the status (retry / not-found classification): the body read rejects instead.
                if (reader !== undefined) c.error(CamundaCore.#redactErrorChain(e, red));
              } finally {
                reader = undefined;
                r = undefined;
              }
            },
            cancel(reason) {
              const rd = reader;
              reader = undefined;
              r = undefined;
              return rd?.cancel(reason).catch(() => {});
            },
          },
          { highWaterMark: 0 }
        ); // demand-driven: an unread body never reads the transport
        return new Response(body, resInit);
      } finally {
        if (pinned) this.#releasePins(pinned);
      }
    };
  }
  #acquirePins(values: readonly string[]): void {
    for (const v of values) {
      const n = this.#pinnedSecrets.get(v) ?? 0;
      if (n === 0) this.#pinVersion++;
      this.#pinnedSecrets.set(v, n + 1);
    }
  }
  #releasePins(values: readonly string[]): void {
    for (const v of values) {
      const n = (this.#pinnedSecrets.get(v) ?? 1) - 1;
      if (n <= 0) {
        this.#pinnedSecrets.delete(v);
        this.#pinVersion++;
      } else this.#pinnedSecrets.set(v, n);
    }
  }
  /** Redacts a body; JSON is redacted per string (keys and values) so it stays valid and untruncated. */
  static #redactBody(text: string, r: (t: string) => string): string {
    let parsed: unknown;
    let hit = false;
    try {
      // Validate first (linear): the token regex below then only ever sees well-formed JSON,
      // so an unterminated string full of escaped quotes cannot make it rescan quadratically.
      JSON.parse(text);
    } catch {
      return r(text);
    }
    try {
      // Numbers are redacted on the raw tokens (as JSON strings) before parsing, so a numeric
      // credential beyond double precision is caught and the body stays valid JSON.
      const pre = text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (m) => {
        if (m.startsWith('"') || r(m) === m) return m;
        hit = true;
        return JSON.stringify(REDACTED);
      });
      parsed = JSON.parse(pre);
    } catch {
      return r(text);
    }
    const walk = (v: unknown, d: number): unknown => {
      if (typeof v === 'string') {
        const x = r(v);
        if (x !== v) hit = true;
        return x;
      }
      if (typeof v === 'number') {
        // A numeric credential echoed as a JSON number (redacted like redactDeep does).
        const t = String(v);
        if (r(t) === t) return v;
        hit = true;
        return REDACTED;
      }
      if (!v || typeof v !== 'object' || d > 64) return d > 64 ? null : v;
      if (Array.isArray(v)) return v.map((x) => walk(x, d + 1));
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        const rk = r(k);
        if (rk !== k) hit = true;
        o[rk] = walk(x, d + 1);
      }
      return o;
    };
    const walked = walk(parsed, 0);
    if (hit || !CamundaCore.#rawHasSecret(text, r)) return JSON.stringify(walked);
    // The raw text holds a secret the parsed values no longer show: keep the result valid
    // JSON, retaining only the (redacted) Problem Details fields and dropping the rest.
    const keep: Record<string, unknown> = { detail: REDACTED };
    if (walked && typeof walked === 'object' && !Array.isArray(walked)) {
      for (const k of ['type', 'title', 'status', 'instance']) {
        const v = (walked as Record<string, unknown>)[k];
        if (v !== undefined) keep[k] = v;
      }
    }
    return JSON.stringify(keep);
  }
  /**
   * Whether the raw text contains a secret. Checked in overlapping windows no larger than the
   * redactor's EFFECTIVE input cap (which a large secret set can lower below
   * MIN_REDACT_INPUT), so a large body's truncation is never mistaken for a hit.
   */
  static #rawHasSecret(text: string, r: (t: string) => string): boolean {
    const cap = (r as { inputCap?: unknown }).inputCap;
    const w = Math.min(
      MIN_REDACT_INPUT,
      typeof cap === 'number' ? Math.floor(cap) : MIN_REDACT_INPUT
    );
    // Fail closed when windows cannot be scanned without truncation.
    if (!(w >= 2)) return r(text) !== text;
    for (let i = 0; i < text.length; i += w / 2) {
      const s = text.slice(i, i + w);
      if (r(s) !== s) return true;
      if (i + w >= text.length) break;
    }
    return false;
  }
  /**
   * Redacts message/stack and nested causes (including string causes). Errors that cannot be
   * rewritten in place (frozen, read-only) are replaced by a sanitized copy keeping name/code.
   */
  static #redactErrorChain(e: unknown, r: (t: string) => string, d = 0): unknown {
    if (typeof e === 'string') return r(e);
    if (!e || typeof e !== 'object') return e;
    const cur: any = e;
    if (d >= 8) {
      // Beyond the depth limit: a redacted placeholder, never the raw subtree.
      const t: any = new Error(`${REDACTED} [error chain truncated]`);
      t.stack = undefined;
      return t;
    }
    const read = (k: string) => {
      try {
        return cur[k];
      } catch {
        return undefined;
      }
    };
    const msg = read('message');
    const stack = read('stack');
    const cause = read('cause');
    const name = read('name');
    const code = read('code');
    const errors = read('errors');
    const want: Record<string, unknown> = {};
    if (typeof msg === 'string') want.message = r(msg);
    if (typeof name === 'string') want.name = r(name);
    if (typeof code === 'string') want.code = r(code);
    // Aggregate members are kept (retry classification inspects them) and sanitized recursively.
    if (Array.isArray(errors)) {
      const next = errors.map((x) => CamundaCore.#redactErrorChain(x, r, d + 1));
      want.errors = next.every((x, i) => x === errors[i]) ? errors : next;
    }
    if (typeof stack === 'string') want.stack = r(stack);
    if (cause !== undefined) want.cause = CamundaCore.#redactErrorChain(cause, r, d + 1);
    // Every other own property (structured metadata such as status, errno, details) is
    // sanitized too; non-secret primitives survive unchanged, so retry classification still works.
    // A key that itself embeds a credential is dropped.
    const handled = new Set(['message', 'stack', 'cause', 'name', 'code', 'errors']);
    const drop: (string | symbol)[] = [];
    let keys: (string | symbol)[] = [];
    try {
      keys = Reflect.ownKeys(cur);
    } catch {
      keys = [];
    }
    const extra: [string | symbol, unknown][] = [];
    for (const k of keys) {
      if (typeof k === 'string' && handled.has(k)) continue;
      const label = typeof k === 'string' ? k : (k.description ?? '');
      if (r(label) !== label) {
        drop.push(k);
        continue;
      }
      let v: unknown;
      try {
        v = cur[k];
      } catch {
        drop.push(k);
        continue;
      }
      const safe = redactDeep(v, r);
      if (safe !== v) extra.push([k, safe]);
    }
    // Serialization/inspection hooks (own or inherited) and private state of user-defined
    // Error subclasses can expose secrets the redaction above cannot see. Only plain built-in
    // errors are rewritten in place; anything else becomes a sanitized plain-Error copy.
    const hooks: (string | symbol)[] = [
      'toJSON',
      'toString',
      Symbol.for('nodejs.util.inspect.custom'),
    ];
    for (const k of keys) if (hooks.includes(k) && !drop.includes(k)) drop.push(k);
    let ok = CamundaCore.#isBuiltinError(cur);
    for (const k of drop) {
      try {
        delete cur[k];
      } catch {
        /* non-configurable */
      }
      try {
        if (Reflect.ownKeys(cur).includes(k)) ok = false;
      } catch {
        ok = false;
      }
    }
    for (const [k, v] of extra) {
      try {
        cur[k] = v;
      } catch {
        /* read-only */
      }
      let now: unknown;
      try {
        now = cur[k];
      } catch {
        now = undefined;
      }
      if (now !== v) ok = false;
    }
    for (const [k, v] of Object.entries(want)) {
      if (read(k) === v) continue;
      try {
        cur[k] = v;
      } catch {
        /* read-only */
      }
      if (read(k) !== v) ok = false;
    }
    if (ok) return e;
    const copy: any = new Error(typeof want.message === 'string' ? want.message : '');
    if (typeof want.name === 'string') copy.name = want.name;
    if (code !== undefined) copy.code = 'code' in want ? want.code : code;
    if ('errors' in want) copy.errors = want.errors;
    copy.stack = typeof want.stack === 'string' ? want.stack : copy.stack;
    if ('cause' in want) copy.cause = want.cause;
    for (const [k, v] of extra) if (typeof k === 'string') copy[k] = v;
    for (const k of keys) {
      if (typeof k !== 'string' || handled.has(k) || drop.includes(k)) continue;
      if (typeof cur[k] === 'function') continue;
      if (extra.some(([x]) => x === k)) continue;
      try {
        copy[k] = cur[k]; // already verified unchanged by redaction
      } catch {
        /* skip */
      }
    }
    return copy;
  }
  /** True when `e`'s prototype is a built-in Error prototype (no user-defined hooks or private state). */
  static #isBuiltinError(e: object): boolean {
    let proto: unknown;
    try {
      proto = Object.getPrototypeOf(e);
    } catch {
      return false;
    }
    const builtins: unknown[] = [
      Error.prototype,
      TypeError.prototype,
      RangeError.prototype,
      SyntaxError.prototype,
      ReferenceError.prototype,
      EvalError.prototype,
      URIError.prototype,
    ];
    if (typeof AggregateError !== 'undefined') builtins.push(AggregateError.prototype);
    if (typeof DOMException !== 'undefined') builtins.push(DOMException.prototype);
    return builtins.includes(proto);
  }
  /** Called by the auth interceptor with the outgoing request and the provider secrets it carries. */
  static #providerValues(hdrs: Record<string, string> | undefined): string[] {
    const values: string[] = [];
    for (const v of Object.values(hdrs ?? {})) {
      if (typeof v !== 'string') continue;
      for (const x of CamundaCore.#secretVariants(v)) if (!values.includes(x)) values.push(x);
    }
    return values;
  }
  /** Known provider secret variants present in a request's headers (Request input and init). */
  #providerValuesIn(input: any, init?: any): string[] {
    const known = this.#knownProviderSecrets();
    const out: string[] = [];
    const scan = (h: unknown) => {
      try {
        if (!h) return;
        new Headers(h as any).forEach((v) => {
          for (const x of CamundaCore.#secretVariants(v))
            if (known.includes(x) && !out.includes(x)) out.push(x);
        });
      } catch {
        /* unreadable headers */
      }
    };
    if (input instanceof Request) scan(input.headers);
    scan(init?.headers);
    return out;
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
   * The redactor for every output sink (logger, support log): all configured credentials
   * (client secret, password, mTLS key + passphrase, id:secret pairs) plus the bearer token the
   * auth facade currently holds. Rebuilt only when the config or the token changes.
   */
  protected _outputRedactor(): (text: string) => string {
    try {
      const cfg = this._config as object;
      const token = currentAccessTokenForRedaction(this._auth);
      const c = this.#redactorCache;
      const prov = this.#knownProviderSecrets();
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
      withMtlsDispatcher(this._config, baseFetch as any, this._log) as any,
      () => this._config.userAgent
    );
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
        knownSecrets: () => [
          ...configuredSecretsForRedaction(this._config),
          ...this.#knownProviderSecrets(),
        ],
        mirrorToLog: opts.telemetry?.mirrorToLog ?? autoMirror,
      });
    }
    // Single redaction boundary for provider credentials: every request through `_fetch`
    // (SDK client and Falcon's topology probe alike) is redacted here.
    this._fetch = this.#pinningFetch(this._fetch ?? ((i: any, n: any) => fetch(i, n))) as any;
    this._client = createClient({
      baseUrl: this._config.restAddress,
      fetch: trackSend(this._fetch as any) as any,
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
      (req, hdrs) => this.#requestSecrets.set(req, CamundaCore.#providerValues(hdrs))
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
    this._config = deepFreeze(config) as Readonly<CamundaConfig>;
    if (next.fetch) this._baseFetch = next.fetch;
    if (next.authProvider) this.#setProvider(next.authProvider);
    if (next.telemetry) this._telemetryHooks = next.telemetry.hooks;
    // Update logger level / transport if provided, else apply config log level. Done before the
    // mTLS dispatcher is built so its weak-key warning goes to the new logger settings.
    if (next.log?.level) this._log.setLevel(next.log.level);
    else this._log.setLevel(this._config.logLevel);
    if (next.log?.transport !== undefined) this._log.setTransport(next.log.transport);
    // Always wrap from the base fetch to avoid accumulating closure layers on repeated configure() calls.
    this._fetch = withUserAgent(
      withMtlsDispatcher(this._config, this._baseFetch as any, this._log) as any,
      () => this._config.userAgent
    );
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
        knownSecrets: () => [
          ...configuredSecretsForRedaction(this._config),
          ...this.#knownProviderSecrets(),
        ],
        mirrorToLog: next.telemetry.mirrorToLog ?? this._autoMirrorPolicy(),
      });
    } else if (this._autoMirrorPolicy()) {
      this._fetch = wrapFetch(this._fetch || (fetch as any), {
        hooks: undefined,
        correlation: this._config.telemetry?.correlation ? () => getCorrelation() : undefined,
        logger: this._log,
        supportLogger: this._supportLogSink,
        knownSecrets: () => [
          ...configuredSecretsForRedaction(this._config),
          ...this.#knownProviderSecrets(),
        ],
        mirrorToLog: true,
      });
    }
    // Single redaction boundary for provider credentials: every request through `_fetch`
    // (SDK client and Falcon's topology probe alike) is redacted here.
    this._fetch = this.#pinningFetch(this._fetch ?? ((i: any, n: any) => fetch(i, n))) as any;
    this._client = createClient({
      baseUrl: this._config.restAddress,
      fetch: trackSend(this._fetch as any) as any,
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
      (req, hdrs) => this.#requestSecrets.set(req, CamundaCore.#providerValues(hdrs))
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
        throw CamundaCore.#redactErrorChain(e, this._outputRedactor());
      }
      const values = CamundaCore.#providerValues(hdrs);
      // Direct lookups (Falcon's topology probe sends them through `_fetch`, bypassing the
      // auth interceptor) stay pinned in their own bounded queue, so interceptor lookups that
      // rotate the window cannot evict them before their fetch starts.
      if (hold && values.length) {
        this.#acquirePins(values);
        this.#heldLookups.push(values);
        const old =
          this.#heldLookups.length > CamundaCore.#HELD_LOOKUPS
            ? this.#heldLookups.shift()
            : undefined;
        if (old) this.#releasePins(old);
      }
      const known = this.#providerSecrets;
      if (values.some((v) => !known.includes(v))) {
        const merged = [...values, ...known.filter((k) => !values.includes(k))];
        this.#providerSecrets = merged.slice(0, CamundaCore.#PROVIDER_SECRET_WINDOW);
      }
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
  onAuthHeaders(
    h: (headers: Record<string, string>) => Record<string, string> | Promise<Record<string, string>>
  ) {
    this._auth.registerHeadersHook(h);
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

  /** Internal invocation helper to apply global backpressure gating + retry + normalization */
  public async _invokeWithRetry<T>(
    op: () => Promise<T>,
    opts: {
      opId: string;
      exempt?: boolean;
      classify?: (e: any) => { retryable: boolean; reason: string };
      retryOverride?: Partial<HttpRetryPolicy> | false;
      /** Job commands: request body, caller signal and per-call retry options. */
      jobCommand?: { body?: any; signal?: AbortSignal; retry?: JobCommandRetryOptions };
    }
  ): Promise<T> {
    const { opId, exempt, classify, retryOverride } = opts;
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
    const baseClassify =
      classify ??
      (initiating ? initiationClassifier(defaultClassify, retryBackpressure) : defaultClassify);
    let attempts = 0;
    const signal: AbortSignal | undefined = undefined; // placeholder if we later pass through
    const permit = exempt ? undefined : await this._bp.acquire(signal);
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
            if (attemptMayHaveApplied(attemptErr)) earlierAttemptMayHaveApplied = true;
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
      if (!exempt) this._bp.release(permit);
    }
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
          deadlineStale: (perCall as any)[JOB_DEADLINE_STALE_PROBE],
          priorAttempt: (perCall as any)[JOB_COMMAND_PRIOR_ATTEMPT],
          onNoAck: (perCall as any)[JOB_COMMAND_NO_ACK_PROBE],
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
        }
      );
      this._bp.recordHealthyHint();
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
