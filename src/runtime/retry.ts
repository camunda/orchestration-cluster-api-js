// Generic HTTP retry abstraction.
// Allows pluggable strategy via CamundaClient.configure in future.
import { type Clock, liveClock } from './clock';
import {
  poolRejectionStep as contractPoolRejectionStep,
  step as contractStep,
  initiationStep,
  MAX_ATTEMPTS,
  MAX_POSITIVE_MS,
  type RetryCommand,
  type RetryDecision,
  type StepArgs,
} from './contractKernel';
import { normalizeError, toBackpressureSdkError, toOutcomeUnknownSdkError } from './errors';
import type { Logger } from './logger';
import { liveRandom, type RandomSource } from './random';
import {
  isProvablyUnsent,
  isTransportAbort,
  setSendGuard,
  wasPreSendError,
  wasSendAttempted,
} from './sendTracking';

export interface RetryContext {
  attempt: number; // 1-based
  maxAttempts: number;
  lastError?: any;
}

export type RetryStrategy = <T>(
  op: () => Promise<T>,
  classify?: (err: any) => RetryClassification
) => Promise<T>;

export type RetryClassification =
  { retryable: true; reason: string } | { retryable: false; reason: string };

export interface HttpRetryPolicy {
  maxAttempts: number; // total attempts including first
  baseDelayMs: number; // initial backoff
  maxDelayMs: number; // cap
}

/** Per-call options for individual SDK method invocations. */
export interface OperationOptions {
  /** Override retry behaviour for this call.
   *  - Pass `false` to disable retry entirely (single attempt).
   *  - Pass a partial policy to override specific fields (merged with global config).
   */
  retry?: Partial<HttpRetryPolicy> | false;
  /**
   * Job commands only (`completeJob`, `failJob`, `throwJobError`): override the job-command
   * retry switch for this call and supply the job's lease `deadline`, which `within-lease`
   * needs. Job workers and enriched job actions set this for you.
   */
  jobCommandRetry?: JobCommandRetryOptions;
  /**
   * Extra HTTP headers sent with this call (every attempt). Intended for request-scoped
   * metadata such as a W3C `traceparent`; the `/effect` client uses it to propagate the
   * active span. Do not use it to set `Authorization` or `Content-Type`: the SDK
   * manages those itself.
   */
  headers?: Record<string, string>;
}

export interface CreateRetryOptions {
  policy: HttpRetryPolicy;
  logger?: Logger;
  clock?: Clock;
  onAttempt?(info: { attempt: number; nextDelayMs: number; reason: string }): void;
  random?: () => number; // for test determinism
}

export function createRetryExecutor(opts: CreateRetryOptions): RetryStrategy {
  const rand = opts.random ?? (() => liveRandom.next());
  const clock = opts.clock ?? liveClock;
  return async function execute<T>(
    op: () => Promise<T>,
    classify?: (err: any) => RetryClassification
  ): Promise<T> {
    const { maxAttempts, baseDelayMs, maxDelayMs } = opts.policy;
    let attempt = 0;
    let lastErr: any;
    while (attempt < maxAttempts) {
      attempt++;
      try {
        return await op();
      } catch (e: any) {
        lastErr = e;
        if (attempt >= maxAttempts) break;
        const decision = classify ? classify(e) : defaultHttpClassifier(e);
        if (!decision.retryable) break;
        // exponential backoff with full jitter
        const exp = baseDelayMs * 2 ** (attempt - 1);
        const cap = Math.min(exp, maxDelayMs);
        const delay = Math.floor(rand() * cap);
        try {
          opts.onAttempt?.({ attempt, nextDelayMs: delay, reason: decision.reason });
          opts.logger?.trace(() => [
            'http.retry.scheduled',
            { attempt: attempt + 1, max: maxAttempts, delayMs: delay, reason: decision.reason },
          ]);
        } catch {
          /* swallow logging errors */
        }
        await clock.sleep(delay);
      }
    }
    throw lastErr;
  };
}

// Default classifier: network errors, fetch AbortError? (not retry), and HTTP 429/503.
export function defaultHttpClassifier(err: any): RetryClassification {
  // Fetch network error heuristic: TypeError with failed to fetch / network error messages
  if (err) {
    // Some generated method wrappers may pessimistically mark errors nonRetryable before
    // we have a chance to refine classification. We still want to treat broker backpressure
    // signals (RESOURCE_EXHAUSTED) as retryable even if flagged nonRetryable upstream.
    if (err.nonRetryable) {
      const status = err.status || err.response?.status;
      const title = err.title || err.response?.data?.title;
      const detail = err.detail || err.response?.data?.detail;
      if (
        status === 500 &&
        ((typeof title === 'string' && /RESOURCE_EXHAUSTED/.test(title)) ||
          (typeof detail === 'string' && /RESOURCE_EXHAUSTED/.test(detail)))
      ) {
        return { retryable: true, reason: 'backpressure-500-title' };
      }
      return { retryable: false, reason: 'explicit-non-retryable' };
    }
    const msg = (err.message || '').toLowerCase();
    if (err.name === 'TypeError' && (msg.includes('fetch') || msg.includes('network'))) {
      return { retryable: true, reason: 'network-error' };
    }
    const status = err.status || err.response?.status;
    if (status === 429) return { retryable: true, reason: 'http-429' }; // always retry 429
    const title = err.title || err.response?.data?.title;
    const detail = err.detail || err.response?.data?.detail;
    if (status === 503) {
      if (title === 'RESOURCE_EXHAUSTED') return { retryable: true, reason: 'backpressure-503' };
      return { retryable: false, reason: 'http-503-non-backpressure' };
    }
    if (status === 500) {
      if (
        (typeof detail === 'string' && /RESOURCE_EXHAUSTED/.test(detail)) ||
        (typeof title === 'string' && /RESOURCE_EXHAUSTED/.test(title))
      ) {
        return { retryable: true, reason: 'backpressure-500-detail' };
      }
      return { retryable: false, reason: 'http-500' };
    }
  }
  return { retryable: false, reason: 'non-retryable' };
}

export async function executeWithHttpRetry<T>(
  fn: () => Promise<T>,
  policy: HttpRetryPolicy,
  logger?: Logger,
  classify: (err: any) => RetryClassification = defaultHttpClassifier,
  onAttempt?: (info: { attempt: number; nextDelayMs: number; reason: string }) => void,
  clock?: Clock,
  random?: RandomSource
): Promise<T> {
  // Use internal executor directly for deterministic single-attempt behavior on non-retryable errors.
  const exec = createRetryExecutor({
    policy,
    logger,
    onAttempt,
    clock,
    random: random && (() => random.next()),
  });
  return exec(fn, classify);
}

/**
 * Initiating calls: they start new work on the cluster. On HTTP 429/503 (backpressure) they
 * fail fast by default with a BackpressureSdkError instead of being retried, so the SDK
 * builds no hidden queue on the producer path (Ada contract `initiate.fail-fast`). The
 * opt-in `CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE` (`initiate.retry-backpressure`)
 * retries them with the normal HTTP retry backoff and budget.
 */
export const INITIATING_OPERATIONS: ReadonlySet<string> = new Set([
  'createProcessInstance',
  'createDeployment',
  'publishMessage',
  'broadcastSignal',
]);

export function isInitiatingOperation(opId: string | undefined): boolean {
  return typeof opId === 'string' && INITIATING_OPERATIONS.has(opId);
}

/** True when an error is an HTTP 429 or 503 response (backpressure for initiating calls). */
export function isInitiationBackpressureStatus(err: any): boolean {
  if (wasPreSendError(err)) return false;
  const s = err?.status ?? err?.response?.status;
  return s === 429 || s === 503;
}

/**
 * True when an error is a caller cancellation: a CancelSdkError, or an AbortError without an
 * HTTP status. A status-bearing AbortError is a transport body-read timeout after a response
 * arrived (see installSendTracking), not a cancellation; neither is a transport abort after
 * send while the caller's signal was not aborted (e.g. a body-read timeout on a 2xx).
 */
export function isCallerCancellation(err: any): boolean {
  if (!err) return false;
  if (err.name === 'CancelSdkError') return true;
  return err.name === 'AbortError' && statusOf(err) === undefined && !isTransportAbort(err);
}

/**
 * True when a failed create may have been applied (Ada #87): any 5xx except 503, or a
 * transport error after the request may have been sent. A 500 whose problem title/detail
 * says RESOURCE_EXHAUSTED is a broker rejection (not applied), and a caller cancellation is
 * a cancellation: neither counts.
 */
export function isCreateOutcomeUnknown(err: any): boolean {
  if (!err || isCallerCancellation(err)) return false;
  if (isResourceExhausted500(err)) return false;
  return isJobCommandOutcomeUnknown(err);
}

/** A 500 whose problem title/detail says RESOURCE_EXHAUSTED: a broker rejection (not applied). */
function isResourceExhausted500(err: any): boolean {
  if (statusOf(err) !== 500) return false;
  const title = err.title ?? err.response?.data?.title;
  const detail = err.detail ?? err.response?.data?.detail;
  return (
    (typeof title === 'string' && /RESOURCE_EXHAUSTED/.test(title)) ||
    (typeof detail === 'string' && /RESOURCE_EXHAUSTED/.test(detail))
  );
}

/**
 * The status a failed attempt reports to the backpressure gate: its HTTP status, with a
 * RESOURCE_EXHAUSTED 500 presented as the 429 it stands for, or 0 when nothing was answered.
 * A status on an error raised before the send (e.g. a 503 from the token endpoint) is not the
 * broker's answer, so it reports 0 too.
 */
export function backpressureStatusOf(err: any): number {
  if (wasPreSendError(err)) return 0;
  return isResourceExhausted500(err) ? 429 : (statusOf(err) ?? 0);
}

/** Mark an error's outcome as unknown (best effort: an error object may be frozen). */
export function flagOutcomeUnknown(err: any): void {
  if (!err || typeof err !== 'object') return;
  try {
    err.outcomeUnknown = true;
  } catch {
    /* frozen error object */
  }
}

/**
 * Run an initiating call. Every retry decision is the contract kernel's `initiationStep`; the
 * adapter maps errors to its inputs, draws the jitter and raises the typed errors:
 * `BackpressureSdkError` for a 429/503, `OutcomeUnknownSdkError` when any attempt may have
 * been applied.
 */
export async function executeInitiationWithRetry<T>(
  op: () => Promise<T>,
  opts: {
    opId: string;
    policy: HttpRetryPolicy;
    retryBackpressure: boolean;
    retryUnknownOutcome: boolean;
    /** Ends the backoff between attempts when the caller cancels. */
    signal?: AbortSignal;
    /** Called with the HTTP status of every attempt (0: no response). */
    onOutcome?: (status: number) => void;
    logger?: Logger;
    clock?: Clock;
    random?: RandomSource;
    onRetry?: (info: { attempt: number; nextDelayMs: number; reason: string }) => void;
  }
): Promise<T> {
  const { opId, policy } = opts;
  const clock = opts.clock ?? liveClock;
  let sawUnknown = false;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await op();
      opts.onOutcome?.(200);
      return result;
    } catch (e: any) {
      opts.onOutcome?.(backpressureStatusOf(e));
      const unknownNow = isCreateOutcomeUnknown(e);
      const decision = initiationDecision(e, attempt, sawUnknown, opts);
      if (unknownNow) sawUnknown = true;
      if (decision?.action !== 'retry') {
        if (sawUnknown && !isCallerCancellation(e)) {
          throw toOutcomeUnknownSdkError(e, { opId, attempts: attempt });
        }
        if (!sawUnknown && isInitiationBackpressureStatus(e)) {
          throw toBackpressureSdkError(e, {
            opId,
            attempts: attempt,
            exhausted: decision?.reason === 'exhausted',
          });
        }
        const normalized = normalizeError(e, { opId });
        if (sawUnknown) flagOutcomeUnknown(normalized);
        throw normalized;
      }
      // Full jitter under the kernel's deterministic exponential ceiling.
      const ceiling = retryCeiling(decision.delayMs, attempt, policy);
      const delay = Math.floor((opts.random ?? liveRandom).next() * ceiling);
      const reason = unknownNow
        ? 'outcome-unknown-opt-in'
        : isInitiationBackpressureStatus(e)
          ? statusOf(e) === 429
            ? 'http-429'
            : 'backpressure-503'
          : defaultHttpClassifier(e).reason;
      try {
        opts.onRetry?.({ attempt, nextDelayMs: delay, reason });
        opts.logger?.trace(() => [
          'http.retry.scheduled',
          { attempt: attempt + 1, max: policy.maxAttempts, delayMs: delay, reason },
        ]);
      } catch {
        /* swallow logging errors */
      }
      await clock.sleep(delay, opts.signal);
    }
  }
}

/** The kernel's decision for a failed initiating attempt; undefined when it is no kernel event. */
function initiationDecision(
  e: any,
  attempt: number,
  sawUnknown: boolean,
  opts: { policy: HttpRetryPolicy; retryBackpressure: boolean; retryUnknownOutcome: boolean }
): RetryDecision | undefined {
  const status = statusOf(e);
  const unknownNow = isCreateOutcomeUnknown(e);
  const rejected500 = isResourceExhausted500(e);
  // Only HTTP answers and transport failures are kernel events. A cancellation, or a local
  // failure that never reached the transport (validation, credentials, a full pool), is final.
  if (isCallerCancellation(e) || wasPreSendError(e)) return undefined;
  if (status === undefined && !unknownNow && !defaultHttpClassifier(e).retryable) return undefined;
  const kAttempt = Math.min(attempt, MAX_ATTEMPTS - 1);
  return initiationStep({
    // As for job commands, the adapter owns a budget larger than the kernel's MAX_ATTEMPTS.
    attempt: kAttempt,
    // A RESOURCE_EXHAUSTED 500 is a proven rejection, which the kernel expresses as 503. It is
    // not one of the statuses `initiate.fail-fast` covers, so it keeps its bounded retry.
    status: rejected500 ? 503 : (status ?? 0),
    requestSent: status !== undefined || unknownNow,
    maxAttempts: attempt < opts.policy.maxAttempts ? MAX_ATTEMPTS : kAttempt,
    baseMs: opts.policy.baseDelayMs,
    maxDelayMs: opts.policy.maxDelayMs,
    sawUnknown,
    retryBackpressure: opts.retryBackpressure || rejected500,
    retryUnknownOutcome: opts.retryUnknownOutcome,
  });
}

/** The kernel's retry delay under the SDK's wider policy domain (zero or very long delays). */
function retryCeiling(kernelDelayMs: number, attempt: number, policy: HttpRetryPolicy): number {
  // The kernel floors base at 1 ms and raises the ceiling to at least base; the SDK's
  // configured maximum (and a zero base delay) must still bound the wait.
  if (policy.baseDelayMs <= 0 || policy.maxDelayMs <= 0) return 0;
  // The kernel's delay domain stops at MAX_POSITIVE_MS; the SDK accepts more. Above that
  // bound the adapter keeps the same exponential formula, unclamped.
  if (policy.baseDelayMs > MAX_POSITIVE_MS || policy.maxDelayMs > MAX_POSITIVE_MS) {
    return unboundedRetryDelayMs(attempt, policy.baseDelayMs, policy.maxDelayMs);
  }
  return Math.min(kernelDelayMs, policy.maxDelayMs);
}

/**
 * Job commands are not idempotent: if one was applied but its response was lost, a retry
 * gets 404 (job not found) and the worker reports a failure for a job that succeeded.
 * They are therefore retried only when the command was demonstrably NOT applied:
 * HTTP 429, HTTP 503, or a connection failure before the request was sent.
 * They are never retried on 504/502/500, a read timeout, or a reset after sending.
 */
export const JOB_COMMAND_OPERATIONS: ReadonlySet<string> = new Set([
  'completeJob',
  'failJob',
  'throwJobError',
]);

export function isJobCommandOperation(opId: string | undefined): boolean {
  return typeof opId === 'string' && JOB_COMMAND_OPERATIONS.has(opId);
}

// Error codes that mean the connection was never established, so the request body was
// never sent (connection refused, DNS failure, connect timeout, TLS handshake failure).
const PRE_SEND_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_CONNECT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_NOT_YET_VALID',
  'UNABLE_TO_GET_ISSUER_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
  // undici's own argument validation (bad header, method, ...), before any socket is opened.
  // ERR_INVALID_URL is deliberately absent: undici also throws it when parsing a redirect's
  // Location, after the request reached the server. An unparseable request URL is covered by
  // the code-less `Failed to parse URL from ...` message below.
  'UND_ERR_INVALID_ARG',
]);
const PRE_SEND_SYSCALLS = new Set(['connect', 'getaddrinfo']);

// Code-less errors that undici's fetch raises while validating a request, before it opens
// a connection. Matched on the exact messages undici emits (fetch spec wording), so an
// unrecognised code-less error still counts as "maybe sent" (outcome unknown).
// These three are also raised when fetch follows a redirect (redirect: 'follow') to a blocked
// port or a non-HTTP(S) scheme, i.e. AFTER the original request reached the server. They
// count as "not sent" only when the original request URL itself explains them; the tracked
// fetch (sendTracking.ts) checks that and marks the error via markRedirectFailure otherwise.
const REDIRECT_REACHABLE_MESSAGES: ReadonlyArray<RegExp> = [
  // fetch's blocked-port list (e.g. port 9): `TypeError: fetch failed` caused by this.
  /^bad port$/,
  // Unsupported URL scheme, e.g. ftp: (cause of `TypeError: fetch failed`).
  /^unknown scheme$/,
  /^URL scheme must be a HTTP\(S\) scheme$/,
];

// Fetch-spec "bad ports" (https://fetch.spec.whatwg.org/#port-blocking).
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

const redirectFailures = new WeakSet<object>();

/** True when the error chain carries a validation error that a followed redirect can raise. */
function hasRedirectReachableMessage(err: any): boolean {
  const seen = new Set<any>();
  let e = err;
  for (let d = 0; e && typeof e === 'object' && !seen.has(e) && d <= 8; d++) {
    seen.add(e);
    if (
      e.code === undefined &&
      typeof e.message === 'string' &&
      REDIRECT_REACHABLE_MESSAGES.some((re) => re.test(e.message))
    ) {
      return true;
    }
    e = e.cause;
  }
  return false;
}

/**
 * True when the original request URL would itself make fetch fail its port/scheme check,
 * so such an error came from the initial dispatch, not from a followed redirect.
 */
function requestUrlFailsFetchChecks(input: unknown): boolean {
  let raw: unknown = input;
  if (input && typeof input === 'object' && typeof (input as any).url === 'string') {
    raw = (input as any).url;
  }
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    return true;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;
  return url.port !== '' && BLOCKED_PORTS.has(Number(url.port));
}

/**
 * Called by the tracked fetch on a transport error. When the error is a port/scheme check
 * failure that the original request URL does not explain, it was raised while following a
 * redirect — after the request reached a server — so it must not count as "not sent".
 * @internal
 */
export function markRedirectFailure(err: unknown, input: unknown): void {
  if (err && typeof err === 'object' && hasRedirectReachableMessage(err)) {
    if (!requestUrlFailsFetchChecks(input)) redirectFailures.add(err);
  }
}

const PRE_SEND_MESSAGES: ReadonlyArray<RegExp> = [
  ...REDIRECT_REACHABLE_MESSAGES,
  // `new Request(...)`/fetch input validation.
  /^Failed to parse URL from /,
  /^Request cannot be constructed from a URL that includes credentials/,
  // Headers validation: `Headers.append: "x\ny" is an invalid header value.` (or name).
  /^Headers\.(append|set): .* is an invalid header (value|name)\.$/s,
];

/**
 * True when a transport error proves the request never left the client (connection was
 * never established). Walks the `cause` chain; an AggregateError qualifies only when all its members do. Unknown
 * transport errors (e.g. a browser's opaque `TypeError: Failed to fetch`) are NOT treated
 * as pre-send: we cannot prove the request was not sent. Code-less errors undici raises
 * while validating the request (bad port, unknown scheme, invalid URL or header) are
 * recognised by their exact message.
 */
export function isRequestNotSentError(err: any): boolean {
  const seen = new Set<any>();
  const visit = (e: any, depth: number): boolean => {
    if (!e || typeof e !== 'object' || seen.has(e) || depth > 8) return false;
    seen.add(e);
    // A port/scheme failure raised while following a redirect: the request was sent.
    if (redirectFailures.has(e)) return false;
    // An aggregate proves "not sent" only if EVERY member does: one post-send member means
    // a request may have been applied. Empty, unknown or cyclic members fail closed. This
    // runs BEFORE (and instead of) the code/syscall checks: Node's NodeAggregateError copies
    // errors[0].code/syscall onto the aggregate itself, which must not short-circuit the rule.
    if (Array.isArray(e.errors)) {
      return e.errors.length > 0 && e.errors.every((x: any) => visit(x, depth + 1));
    }
    if (typeof e.code === 'string') {
      // Explicit allowlist only: generic ERR_TLS_* / ERR_SSL_* codes also cover failures on
      // an established connection (e.g. a bad record MAC) after the request was sent.
      if (PRE_SEND_CODES.has(e.code)) return true;
    }
    if (typeof e.syscall === 'string' && PRE_SEND_SYSCALLS.has(e.syscall)) return true;
    if (
      e.code === undefined &&
      typeof e.message === 'string' &&
      PRE_SEND_MESSAGES.some((re) => re.test(e.message))
    ) {
      return true;
    }
    return visit(e.cause, depth + 1);
  };
  return visit(err, 0);
}

function statusOf(err: any): number | undefined {
  const s = err?.status ?? err?.response?.status;
  return typeof s === 'number' ? s : undefined;
}

/** Retry classifier for job commands (see {@link JOB_COMMAND_OPERATIONS}). */
export function jobCommandHttpClassifier(err: any): RetryClassification {
  const status = statusOf(err);
  if (status === 429) return { retryable: true, reason: 'http-429' };
  if (status === 503) return { retryable: true, reason: 'backpressure-503' };
  if (status === undefined && isRequestNotSentError(err)) {
    return { retryable: true, reason: 'network-error-not-sent' };
  }
  return { retryable: false, reason: 'job-command-not-retryable' };
}

/**
 * True when a failed job command may nevertheless have been applied by the broker:
 * any 5xx other than 503 (e.g. 504 gateway timeout, 502, 500), or a transport error
 * after the request may have been sent (read timeout, connection reset, abort).
 */
export function isJobCommandOutcomeUnknown(err: any): boolean {
  if (!err) return false;
  // Raised before the request reached the transport (e.g. a credential lookup that failed
  // with its own 502/504): its status is not an answer to this request, so not applied.
  if (wasPreSendError(err)) return false;
  const status = statusOf(err);
  if (status !== undefined) return status >= 500 && status !== 503;
  if (
    err.name === 'ValidationSdkError' ||
    err.name === 'CamundaValidationError' ||
    err.code === 'VALIDATION_ERROR'
  ) {
    return false;
  }
  // Sent over another transport (Falcon) and never answered: no HTTP send was recorded.
  if (err.outcomeUnknown === true) return true;
  // A failure before the request reached fetch (body serialization, request interceptors)
  // was certainly not applied; only failures after send may have been.
  if (!wasSendAttempted(err)) return false;
  return !isRequestNotSentError(err);
}

// ---------------------------------------------------------------------------------------
// Job-command retry rule (issue #744): retry depends on whether the command is fenced by
// a job lease token.
//
// | Command      | Lease token present          | No lease token                         |
// |--------------|------------------------------|----------------------------------------|
// | completeJob  | retry not-applied + unknown  | retry not-applied + unknown            |
// | failJob      | retry not-applied + unknown  | retry not-applied; unknown per switch  |
// | throwJobError| retry not-applied + unknown  | same as failJob                        |
//
// After a retry: 404 means the first attempt landed or the job is gone (done, debug log);
// 409 on a leased command means the job was re-activated (superseded, info log).
// ---------------------------------------------------------------------------------------

/**
 * Whether an unfenced (no lease token) `failJob` / `throwJobError` is retried after an
 * unknown outcome (504, timeout, connection reset after send).
 * - `'off'` (default): not retried.
 * - `'within-lease'`: retried only while this worker can still hold the job, i.e. until
 *   `deadline - leaseMarginMs`.
 */
export type UnfencedFailAndErrorRetry = 'off' | 'within-lease';

/** Job-command retry settings (client config, environment, or per worker). */
export interface JobCommandRetryConfig {
  /** Retry of unfenced failJob/throwJobError after an unknown outcome. Default `'off'`. */
  unfencedFailAndError: UnfencedFailAndErrorRetry;
  /** Safety margin (ms) before the job deadline at which `within-lease` retries stop. Default `2000`. */
  leaseMarginMs: number;
}

/** Per-call job-command retry options (see {@link OperationOptions.jobCommandRetry}). */
export interface JobCommandRetryOptions extends Partial<JobCommandRetryConfig> {
  /**
   * The job's lease deadline (epoch ms, or an ISO date string) from the activated job.
   * Required for `within-lease` retries; without it an unfenced fail/error is not retried
   * after an unknown outcome.
   */
  deadline?: number | string | null;
}

/**
 * The job-lease registry's view of one job command (see jobLeaseRegistry.ts and
 * docs/design/job-lease-tracking.md section 3.4).
 * @internal
 */
export interface JobCommandLease {
  /**
   * The key is known to the registry (an activation handle, or a tracked bare key). Read at
   * every fence check: an implementation may resolve it live (a getter).
   */
  readonly tracked: boolean;
  /** The activation's deadline (epoch ms), when the call carries an activation handle. */
  deadline?: number;
  /**
   * Fence check before EVERY unfenced fail/error retry (any policy, any error class):
   * invalidated, superseded, closed, barrier, outstanding activation or `lost` for the type.
   */
  fenced(): boolean;
  /** Unknown-outcome path only: fence check plus a known deadline outside the margin. */
  mayRetryUnfenced(now: number, margin: number): boolean;
  /**
   * Arm the per-type activation send gate for an unfenced retry about to be sent (design 3.3
   * rule 9); returns its settle function. Called synchronously right after the fence check.
   */
  armSendGate?(
    cutoffMs: number | undefined
  ): ((outcome: 'known' | 'unknown') => void) & { expired?: () => boolean };
}

/**
 * Internal key on per-call `jobCommandRetry` options: the command was already sent once over
 * another transport (Falcon) and answered 429/503 (not applied). The REST send is then a
 * retry, so the lease fence applies to it from the first REST attempt.
 * @internal
 */
export const JOB_COMMAND_PRIOR_ATTEMPT: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobCommandPriorAttempt'
);

/**
 * Internal key on per-call `jobCommandRetry` options: a callback invoked when the command
 * resolves WITHOUT a successful acknowledgement — a retry answered 404 (job gone) or 409
 * (superseded leased command). The caller must not count such a result as confirmed.
 * @internal
 */
export const JOB_COMMAND_NO_ACK_PROBE: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobCommandNoAckProbe'
);

export const DEFAULT_JOB_COMMAND_RETRY: JobCommandRetryConfig = {
  unfencedFailAndError: 'off',
  leaseMarginMs: 2000,
};

/** Error class of a failed job-command attempt. */
export type JobCommandErrorClass = 'not-applied' | 'unknown' | 'not-found' | 'other';

/**
 * True when a failed attempt provably never reached the transport (raised before send, or a
 * transport error proving no connection, with no send recorded). Positive evidence only.
 * @internal
 */
export function wasAbortedBeforeSend(e: unknown): boolean {
  return wasPreSendError(e) || (isProvablyUnsent(e) && isRequestNotSentError(e));
}

export function classifyJobCommandError(err: any): JobCommandErrorClass {
  if (jobCommandHttpClassifier(err).retryable) return 'not-applied';
  if (statusOf(err) === 404) return 'not-found';
  if (isJobCommandOutcomeUnknown(err)) return 'unknown';
  return 'other';
}

/** True when the error (or a wrapped cause) is a local transport-pool rejection (never sent). */
function isTransportPoolRejection(err: unknown): boolean {
  let cur: any = err;
  for (let i = 0; cur && typeof cur === 'object' && i < 8; cur = cur.cause, i++) {
    if (cur.code === 'TRANSPORT_POOL_EXHAUSTED') return true;
  }
  return false;
}

function deadlineMs(d: number | string | null | undefined): number | undefined {
  if (typeof d === 'number' && Number.isFinite(d)) return d;
  if (typeof d === 'string' && d.trim() !== '') {
    const n = /^\d+$/.test(d.trim()) ? Number(d) : Date.parse(d);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Map a failed job-command attempt to the contract kernel's `(status, requestSent)` inputs.
 * Status 0 is a transport error (`requestSent` tells whether the body may have reached the
 * broker). A failure that is neither HTTP nor transport — validation, serialization, a
 * request interceptor before send — maps to -1, which the kernel treats as terminal.
 * @internal
 */
export function jobCommandKernelInputs(err: any): { status: number; requestSent: boolean } {
  const status = statusOf(err);
  if (status !== undefined) return { status, requestSent: true };
  if (isRequestNotSentError(err)) return { status: 0, requestSent: false };
  if (isJobCommandOutcomeUnknown(err)) return { status: 0, requestSent: true };
  return { status: -1, requestSent: false };
}

const KERNEL_COMMAND: Record<string, RetryCommand> = {
  completeJob: 'complete',
  failJob: 'fail',
  throwJobError: 'throw',
};

export interface JobCommandExecution {
  opId: string;
  /** The command's request body (`jobKey`, `jobLeaseToken`). */
  body?: any;
  /** Caller's abort signal: no retry once it is aborted. */
  signal?: AbortSignal;
  /** Effective switch settings (per call / worker > client config > env > default). */
  settings: JobCommandRetryConfig;
  /** The job's lease deadline (epoch ms or ISO string). */
  deadline?: number | string | null;
  /**
   * The job-lease registry's view of this command. When present it decides unfenced
   * fail/error retries (fence before every retry; activation-bound eligibility after an
   * unknown outcome). Absent: only the explicit `deadline` bounds them (low-level callers).
   */
  lease?: JobCommandLease;
  /** Called when the command resolves without a successful ack (retry answered 404/409). */
  onNoAck?: () => void;
  /**
   * The error of a not-applied attempt already sent over another transport (Falcon 429/503).
   * The first REST send then counts as a retry: the lease fence is checked before it and at
   * its send boundary.
   */
  priorAttempt?: unknown;
}

/**
 * Execute a job command under the lease-fencing retry rule. Reuses the HTTP retry policy
 * (attempt limit, exponential backoff with full jitter). Resolves `undefined` when a retry
 * is answered with 404 (or 409 for a leased command): the command is treated as done.
 *
 * A thrown error carries `operationId`, `attempts`, `outcomeUnknown` (some attempt may have
 * been applied) and `retriesExhausted` (the attempt limit was reached on a retryable error).
 */
export async function executeJobCommandWithRetry<T>(
  op: () => Promise<T>,
  exec: JobCommandExecution,
  policy: HttpRetryPolicy,
  opts: {
    logger?: Logger;
    clock?: Clock;
    random?: RandomSource;
    /** Called once per scheduled retry, with the attempt that failed and the delay before the next. */
    onRetry?: (info: { attempt: number; nextDelayMs: number; reason: string }) => void;
    /** The caller disabled retries (`retry: false`): no retry of any kind, pool rejections included. */
    retryDisabled?: boolean;
  } = {}
): Promise<T | undefined> {
  const clock = opts.clock ?? liveClock;
  const rand = () => (opts.random ?? liveRandom).next();
  const fenced = exec.body?.jobLeaseToken != null && exec.body.jobLeaseToken !== '';
  const jobKey = exec.body?.jobKey;
  // The cutoff deadline is a property of the call: the earliest of the explicit per-call
  // deadline and the activation's own deadline, when either is known.
  const explicitDeadline = deadlineMs(exec.deadline);
  const leaseDeadline = exec.lease?.deadline;
  const deadline =
    explicitDeadline === undefined
      ? leaseDeadline
      : leaseDeadline === undefined
        ? explicitDeadline
        : Math.min(explicitDeadline, leaseDeadline);
  const margin = exec.settings.leaseMarginMs;
  // A negative or non-finite margin would move the cutoff past the deadline: fail closed.
  const marginValid = typeof margin === 'number' && Number.isFinite(margin) && margin >= 0;
  if (!marginValid && exec.settings.unfencedFailAndError === 'within-lease') {
    opts.logger?.warn('job.command.retry.invalidLeaseMargin', {
      leaseMarginMs: margin,
      detail: 'within-lease retries disabled for this command',
    });
  }
  const unknownRetryAllowed = (): boolean => {
    if (exec.opId === 'completeJob' || fenced) return true;
    if (
      exec.settings.unfencedFailAndError !== 'within-lease' ||
      deadline === undefined ||
      !marginValid
    ) {
      return false;
    }
    const now = clock.now();
    if (now >= deadline - margin) return false;
    // The registry requires an activation-bound handle that is still latest and unfenced.
    if (exec.lease && !exec.lease.mayRetryUnfenced(now, margin)) return false;
    return true;
  };
  // Fence every retry to THIS activation. A fenced command re-sends the request body built
  // once per call, so every retry carries this activation's lease token and the broker
  // rejects it (409) for a newer activation. An unfenced command has no such fence: it stops
  // once this activation's lease has (nearly) expired, since the job may by then be
  // re-activated. Checked after each backoff and again right before the retry is sent.
  const retryFenceBroken = (): boolean => {
    // completeJob is exempt: issue #744 allows completion retries after activation expiry
    // (at-least-once; a late complete only finishes the job early).
    if (fenced || exec.opId === 'completeJob') return false;
    // The registry fences retries of a tracked activation once it may no longer hold the job
    // (timeout changed, newer activation, barrier, outstanding/lost activation for the type).
    // A never-seen bare key is not tracked: it keeps today's behaviour (compatibility path).
    if (exec.lease?.tracked && exec.lease.fenced()) return true;
    if (deadline === undefined) return false;
    return clock.now() >= deadline - (marginValid ? margin : 0);
  };
  let attempt = 0;
  let gateSettle:
    | (((outcome: 'known' | 'unknown') => void) & { expired?: () => boolean })
    | undefined;
  let gateUnknown = false;
  let anyUnknown = false;
  let poolRejections = 0;
  // True while the next send is a retry of a pool-rejected (never sent) attempt. Such a retry
  // must start before the job's deadline for every command (Ada #124), including the ones the
  // ordinary fence exempts (completeJob, lease-token commands).
  let poolRetryPending = false;
  const poolDeadlinePassed = (): boolean =>
    poolRetryPending && (deadline === undefined || clock.now() >= deadline);
  // Retry state for fencing, separate from the HTTP attempt budget: a pool retry is a retry.
  const isRetry = (): boolean => attempt > 1 || poolRejections > 0;
  let lastError: any;
  // A not-applied attempt already sent over another transport is attempt 1: it goes through
  // the same retry decision and backoff as any failed attempt (attempt limit, retry: false).
  let pendingPrior: { error: unknown } | undefined =
    exec.priorAttempt !== undefined ? { error: exec.priorAttempt } : undefined;
  // Re-check the lease cutoff right before each unfenced retry reaches the transport: request
  // interceptors (e.g. authentication) may wait after the check below the backoff sleep.
  const cutoffMarker = Symbol('lease-cutoff');
  const unfencedUnknownGate = () => anyUnknown && !fenced && exec.opId !== 'completeJob';
  if (exec.signal) {
    setSendGuard(exec.signal, (resend) => {
      // An in-attempt resend (the 401 retry) is a retry for fencing purposes.
      if (
        (isRetry() || resend === true) &&
        (exec.signal?.aborted ||
          poolDeadlinePassed() ||
          retryFenceBroken() ||
          // The gate's watchdog expired (e.g. while authentication delayed the send): polling
          // has resumed and may re-activate the job, so this retry must not be sent.
          gateSettle?.expired?.() === true ||
          (unfencedUnknownGate() && !unknownRetryAllowed()))
      ) {
        const err: any = new Error('Job-command retry stopped at the lease cutoff');
        err[cutoffMarker] = true;
        return err;
      }
      // Hold the activation send gate for a resend exactly as for an outer retry.
      if (resend === true && !gateSettle && !fenced && exec.opId !== 'completeJob' && exec.lease) {
        gateSettle = exec.lease.armSendGate?.(
          deadline === undefined ? undefined : deadline - (marginValid ? margin : 0)
        );
      }
      return undefined;
    });
  }
  const hitCutoff = (e: any): boolean => {
    for (let c = e, i = 0; c && typeof c === 'object' && i < 8; c = c.cause, i++) {
      if (c[cutoffMarker]) return true;
    }
    return false;
  };
  try {
    for (;;) {
      attempt++;
      try {
        if (pendingPrior) {
          const prior = pendingPrior.error;
          pendingPrior = undefined;
          throw prior;
        }
        // An unfenced retry holds its job type's activation send gate until its outcome is
        // known (rule 9): armed synchronously after the fence check that preceded it, so no
        // activation can begin in between.
        // One gate per command: it stays up across later retries and backoffs, and settles
        // when the command finishes (unknown if any gated attempt had an unknown outcome).
        if (
          isRetry() &&
          !gateSettle &&
          !fenced &&
          exec.opId !== 'completeJob' &&
          // Untracked (never-seen) keys too: an activation could acquire the key while this
          // retry is pending. Their type is unknown, so the gate defers every type.
          exec.lease
        ) {
          gateSettle = exec.lease.armSendGate?.(
            deadline === undefined ? undefined : deadline - (marginValid ? margin : 0)
          );
        }
        return await op();
      } catch (e: any) {
        // Stopped at the send boundary (cutoff guard): never sent, not an unknown outcome.
        if (
          gateSettle &&
          !hitCutoff(e) &&
          (isJobCommandOutcomeUnknown(e) ||
            classifyJobCommandError(e) === 'unknown' ||
            // A cancelled attempt's outcome is equally unknown (design 3.3 rule 9), unless
            // it was cancelled before it reached the transport: it sent nothing.
            (exec.signal?.aborted === true && !wasAbortedBeforeSend(e)))
        ) {
          gateUnknown = true;
        }
        if (lastError !== undefined && hitCutoff(e)) {
          throw tagJobCommandError(lastError, {
            operationId: exec.opId,
            attempts: attempt - 1,
            outcomeUnknown: anyUnknown ? true : undefined,
          });
        }
        lastError = e;
        const cls = classifyJobCommandError(e);
        // Cancellation stays in the adapter: once the caller aborted, no retry is sent.
        if (exec.signal?.aborted) {
          throw tagJobCommandError(e, {
            operationId: exec.opId,
            attempts: attempt,
            outcomeUnknown: anyUnknown || cls === 'unknown' ? true : undefined,
          });
        }
        // Rejected by the local transport pool: never sent. The kernel's Pool_Rejection_Step
        // retries it while the retry would be sent before the job's lease deadline (Ada #124,
        // `transport.pool-rejected-command`), so a pending activation long poll holding the
        // pool cannot make a finished handler's command fail unsent. It does not spend the
        // HTTP retry budget: no attempt reached the broker.
        if (isTransportPoolRejection(e)) {
          poolRejections++;
          poolRetryPending = true;
          const now = clock.now();
          // `retry: false` disables this retry too.
          const poolDecision = opts.retryDisabled
            ? { action: 'giveUp', delayMs: 0 }
            : contractPoolRejectionStep({
                kind: 'jobCommand',
                attempt: Math.min(poolRejections, MAX_ATTEMPTS),
                nowMs: Math.max(0, Math.floor(now)),
                // 0 = unknown: the kernel gives up at once.
                deadlineMs: deadline === undefined ? 0 : Math.max(0, Math.floor(deadline)),
                // Capped by the configured maximum: the kernel raises maxDelayMs to at least baseMs.
                baseMs: Math.max(1, Math.min(policy.baseDelayMs, policy.maxDelayMs)),
                maxDelayMs: Math.max(1, policy.maxDelayMs),
              });
          if (poolDecision.action !== 'retry') {
            throw tagJobCommandError(e, {
              operationId: exec.opId,
              attempts: attempt,
              outcomeUnknown: anyUnknown ? true : undefined,
              retriesExhausted: poolRejections > 1 ? true : undefined,
            });
          }
          // Full jitter under the kernel delay: the retry still starts before the deadline.
          const delay = Math.floor(rand() * poolDecision.delayMs);
          opts.logger?.debug(() => [
            'job.command.retry.poolRejected',
            { jobKey, operation: exec.opId, attempt: poolRejections, delayMs: delay },
          ]);
          opts.onRetry?.({ attempt, nextDelayMs: delay, reason: 'pool-rejected' });
          // Abortable: a cancel during the backoff releases the timer (and the send gate) at once.
          await clock.sleep(delay, exec.signal).catch(() => {});
          if (exec.signal?.aborted || retryFenceBroken() || poolDeadlinePassed()) {
            throw tagJobCommandError(e, {
              operationId: exec.opId,
              attempts: attempt,
              outcomeUnknown: anyUnknown ? true : undefined,
            });
          }
          // An unsent attempt does not count against the attempt budget.
          attempt--;
          continue;
        }
        poolRetryPending = false;
        // The retry decision is the contract kernel's Step (one decision, no second status
        // table). The adapter supplies the clock-derived `withinCutoff` and draws the jitter.
        const kAttempt = Math.min(attempt, MAX_ATTEMPTS - 1);
        const kernelArgs: StepArgs = {
          class: 'jobCommand',
          // The kernel models a bounded attempt counter (MAX_ATTEMPTS = 100); the SDK accepts larger
          // budgets. The adapter owns the budget: below it, present an attempt the kernel can still
          // retry from; at it, present the budget as spent. The delay is capped below either way.
          attempt: kAttempt,
          ...jobCommandKernelInputs(e),
          maxAttempts: attempt < policy.maxAttempts ? MAX_ATTEMPTS : kAttempt,
          baseMs: policy.baseDelayMs,
          maxDelayMs: policy.maxDelayMs,
          command: KERNEL_COMMAND[exec.opId] ?? 'complete',
          fenced,
          sawUnknown: anyUnknown,
          withinCutoff: unknownRetryAllowed(),
        };
        const decision = contractStep(kernelArgs);
        if (cls === 'unknown') anyUnknown = true;
        if (decision.action === 'done') {
          exec.onNoAck?.();
          if (cls === 'not-found') {
            opts.logger?.debug(() => [
              'job.command.retry.notFound',
              { jobKey, operation: exec.opId, attempt, detail: 'first attempt landed or job gone' },
            ]);
          } else {
            opts.logger?.info(() => [
              'job.command.retry.superseded',
              { jobKey, operation: exec.opId, attempt, detail: 'job was re-activated' },
            ]);
          }
          return undefined;
        }
        // Once any attempt had an unknown outcome, an unfenced fail/error may only be retried
        // within the lease, even when the latest attempt was proven not applied (429/503).
        const unfencedUncertain = unfencedUnknownGate();
        if (decision.action === 'giveUp') {
          // Exhausted: the kernel would have retried with one more attempt available.
          const exhausted =
            contractStep({ ...kernelArgs, maxAttempts: kAttempt + 1 }).action === 'retry';
          throw tagJobCommandError(e, {
            operationId: exec.opId,
            attempts: attempt,
            outcomeUnknown: anyUnknown ? true : undefined,
            retriesExhausted: exhausted ? true : undefined,
          });
        }
        // Full jitter under the kernel's deterministic exponential ceiling.
        let delay = Math.floor(rand() * retryCeiling(decision.delayMs, kAttempt, policy));
        // A within-lease retry must start before deadline - margin.
        if (unfencedUncertain && deadline !== undefined && marginValid) {
          delay = Math.max(0, Math.min(delay, deadline - margin - clock.now() - 1));
        }
        opts.logger?.trace(() => [
          'http.retry.scheduled',
          { attempt: attempt + 1, max: policy.maxAttempts, delayMs: delay, reason: cls },
        ]);
        opts.onRetry?.({ attempt, nextDelayMs: delay, reason: cls });
        await clock.sleep(delay);
        // A cancel that landed during the backoff: the retry must never be sent.
        if (exec.signal?.aborted) {
          opts.logger?.debug(() => [
            'job.command.retry.cancelled',
            { jobKey, operation: exec.opId, attempt, detail: 'retry dropped' },
          ]);
          throw tagJobCommandError(e, {
            operationId: exec.opId,
            attempts: attempt,
            outcomeUnknown: anyUnknown ? true : undefined,
          });
        }
        // A delayed timer must not send an unfenced fail/error after the lease cutoff.
        // Nor may any retry run once it could reach a newer activation of the job.
        if (retryFenceBroken() || (unfencedUncertain && !unknownRetryAllowed())) {
          opts.logger?.debug(() => [
            'job.command.retry.leaseCutoff',
            { jobKey, operation: exec.opId, attempt, detail: 'retry dropped' },
          ]);
          throw tagJobCommandError(e, {
            operationId: exec.opId,
            attempts: attempt,
            outcomeUnknown: anyUnknown ? true : undefined,
          });
        }
      }
    }
  } finally {
    // The command is finished: release the send gate. An unknown gated attempt may still
    // apply, so it converts to the sticky per-type `lost` fence before release.
    gateSettle?.(gateUnknown ? 'unknown' : 'known');
    if (exec.signal) setSendGuard(exec.signal, undefined);
  }
}

/**
 * Attach retry metadata to a job-command error. An error that cannot carry it (frozen or
 * non-extensible) is wrapped in a mutable error with the same name, message and status,
 * keeping the original as `cause`, so the classification is never lost.
 */
/** `baseMs * 2^(attempt-1)` capped at `maxDelayMs` (`baseMs` is clamped to it): the kernel's formula without its bound. */
export function unboundedRetryDelayMs(attempt: number, baseMs: number, maxDelayMs: number): number {
  // The configured maximum always caps the delay, as in the in-bound branch.
  const max = maxDelayMs;
  let d = Math.min(baseMs, max);
  for (let i = 2; i <= attempt; i++) {
    if (d > max / 2) return max;
    d *= 2;
  }
  return Math.min(d, max);
}

function tagJobCommandError(e: any, tags: Record<string, unknown>): any {
  if (!e || typeof e !== 'object') return e;
  let target = e;
  const fits = Object.entries(tags).every(
    ([k, v]) => v === undefined || (k === 'operationId' && e[k] != null) || isWritable(e, k)
  );
  if (!fits) {
    target = new Error(String(e.message ?? e), { cause: e });
    target.name = e.name ?? 'Error';
    const status = statusOf(e);
    if (status !== undefined) target.status = status;
    if (e.operationId != null) target.operationId = e.operationId;
  }
  for (const [k, v] of Object.entries(tags)) {
    if (v === undefined) continue;
    if (k === 'operationId') target[k] ??= v;
    else target[k] = v;
  }
  return target;
}

function isWritable(o: any, k: string): boolean {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (d) return !!(d.writable || d.set);
  return Object.isExtensible(o);
}
