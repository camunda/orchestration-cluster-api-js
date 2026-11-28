// Generic HTTP retry abstraction.
// Allows pluggable strategy via CamundaClient.configure in future.
import { type Clock, liveClock } from './clock';
import type { Logger } from './logger';
import { liveRandom, type RandomSource } from './random';
import { wasSendAttempted } from './sendTracking';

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
  | { retryable: true; reason: string }
  | { retryable: false; reason: string };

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
]);
const PRE_SEND_SYSCALLS = new Set(['connect', 'getaddrinfo']);

/**
 * True when a transport error proves the request never left the client (connection was
 * never established). Walks the `cause` chain; an AggregateError qualifies only when all its members do. Unknown
 * transport errors (e.g. a browser's opaque `TypeError: Failed to fetch`) are NOT treated
 * as pre-send: we cannot prove the request was not sent.
 */
export function isRequestNotSentError(err: any): boolean {
  const seen = new Set<any>();
  const visit = (e: any, depth: number): boolean => {
    if (!e || typeof e !== 'object' || seen.has(e) || depth > 8) return false;
    seen.add(e);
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
  const status = statusOf(err);
  if (status !== undefined) return status >= 500 && status !== 503;
  if (
    err.name === 'ValidationSdkError' ||
    err.name === 'CamundaValidationError' ||
    err.code === 'VALIDATION_ERROR'
  ) {
    return false;
  }
  // A failure before the request reached fetch (body serialization, request interceptors)
  // was certainly not applied; only failures after send may have been.
  if (!wasSendAttempted(err)) return false;
  return !isRequestNotSentError(err);
}
