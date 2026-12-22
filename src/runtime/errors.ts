// Unified SDK error typing utilities.
// Goal: Allow user code to discriminate errors in catch blocks with strong typing.

/**
 * Internal marker on a retryable HTTP error built without a stack trace (#989). Such an
 * error is normally swallowed by the retry loop; when it does reach the caller (retries
 * exhausted), normalizeError captures its stack there, once.
 */
export const DEFERRED_STACK: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/deferredStack'
) as any;

function captureDeferredStack(err: Error): void {
  try {
    delete (err as any)[DEFERRED_STACK];
    // Drop the lazy accessor installed by responseEvaluation before capturing.
    Object.defineProperty(err, 'stack', { value: undefined, writable: true, configurable: true });
    if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(err, normalizeError);
    else err.stack = new Error(err.message).stack;
  } catch {
    /* frozen error object: keep it as is */
  }
}

// RFC 9457 / RFC 7807 style Problem Details passthrough (type, title, status, detail, instance)
export interface HttpSdkError extends Error {
  status: number;
  operationId?: string;
  retries?: { attempt: number; max: number };
  cause?: unknown;
  type?: string;
  title?: string;
  detail?: string;
  instance?: string;
  // marker for type guard
  name: 'HttpSdkError';
}

export interface ValidationSdkError extends Error {
  side: 'request' | 'response';
  operationId: string;
  issues?: unknown;
  name: 'ValidationSdkError';
}

export interface AuthSdkError extends Error {
  status?: number;
  cause?: unknown;
  name: 'AuthSdkError';
}

export interface NetworkSdkError extends Error {
  cause?: unknown;
  /**
   * Transport-level discriminator, when the failure carried one. `'TRANSPORT_POOL_EXHAUSTED'`:
   * the REST call was not admitted (CAMUNDA_SDK_HTTP_MAX_CONNECTIONS reached under FAIL_FAST,
   * or CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS expired); it was not sent.
   */
  code?: string;
  /** `true` when retrying the same call cannot help (e.g. TRANSPORT_POOL_EXHAUSTED). */
  nonRetryable?: boolean;
  name: 'NetworkSdkError';
}

export interface CancelSdkError extends Error {
  operationId?: string;
  name: 'CancelSdkError';
}

/**
 * Raised by a generated dependent-presence (`x-present-when`) guard when the
 * server returns a response shape that predates the feature — e.g. a lease
 * token was requested but the payload cannot support the derived presence
 * contract. It is **terminal, not transient**: retrying the same request
 * against the same server can never satisfy the contract, so it is marked
 * `nonRetryable` and a job worker stops rather than looping on backoff.
 */
export interface PresentWhenUnsupportedError extends Error {
  operationId?: string;
  cause?: unknown;
  /** Always `true` — retrying cannot change an unsupported server response shape. */
  nonRetryable: true;
  name: 'PresentWhenUnsupportedError';
}

/**
 * Raised by an initiating call (`createProcessInstance`, `createDeployment` / deploy,
 * `publishMessage`, `broadcastSignal`) that the cluster answered with **429 or 503**
 * (backpressure). The request was not applied, so it is safe to retry, but the SDK does
 * not retry it by default: initiating calls fail fast so no hidden queue builds up on the
 * producer path (Ada contract `initiate.fail-fast`). Opt in to retries with
 * `CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE=true` (or the `retryInitiationBackpressure`
 * client option, Ada `initiate.retry-backpressure`); a spent retry budget still raises
 * this error.
 *
 * Distinct from `HttpSdkError` (terminal / other statuses) and from errors marked
 * `outcomeUnknown` (the request may have been applied).
 */
export interface BackpressureSdkError extends Error {
  status: number;
  operationId?: string;
  /** Number of attempts that were sent (1 unless the opt-in retry is on). */
  attempts?: number;
  /** `true` when the opt-in retry was on and its budget was spent. */
  exhausted?: boolean;
  cause?: unknown;
  type?: string;
  title?: string;
  detail?: string;
  instance?: string;
  name: 'BackpressureSdkError';
}

/**
 * Raised by a non-idempotent create (`createProcessInstance`, `createDeployment` / deploy,
 * `publishMessage`, `broadcastSignal`) whose outcome is **unknown**: the cluster answered
 * 502/504 (or another 5xx other than 503), or the connection failed after the request was
 * sent. The broker may have applied it, so the SDK does not retry it by default: a resend
 * could, for example, start a second process instance (Ada contract
 * https://github.com/camunda/orchestration-cluster-api-ada/issues/87). Reconcile instead,
 * for example by searching for the instance by business key. Opt in to retries (accepting
 * duplicates) with `CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME=true` or the `retryUnknownOutcome`
 * client option.
 */
export interface OutcomeUnknownSdkError extends Error {
  /** HTTP status of the last attempt; absent for a transport error. */
  status?: number;
  operationId?: string;
  /** Number of attempts that were sent. */
  attempts?: number;
  /** Always `true`. */
  outcomeUnknown: true;
  cause?: unknown;
  type?: string;
  title?: string;
  detail?: string;
  instance?: string;
  name: 'OutcomeUnknownSdkError';
}

export type SdkError =
  | HttpSdkError
  | BackpressureSdkError
  | OutcomeUnknownSdkError
  | ValidationSdkError
  | AuthSdkError
  | NetworkSdkError
  | CancelSdkError
  | PresentWhenUnsupportedError;

export function isSdkError(e: unknown): e is SdkError {
  return (
    !!e &&
    typeof e === 'object' &&
    'name' in e &&
    [
      'HttpSdkError',
      'BackpressureSdkError',
      'OutcomeUnknownSdkError',
      'ValidationSdkError',
      'AuthSdkError',
      'NetworkSdkError',
      'CancelSdkError',
      'PresentWhenUnsupportedError',
    ].includes((e as any).name)
  );
}

/**
 * Discriminates the terminal dependent-presence guard error. A worker poll loop
 * uses this to stop instead of rescheduling: the fault is a server/contract
 * mismatch, not a transient transport error, so exponential backoff would loop
 * forever.
 */
export function isPresentWhenUnsupportedError(e: unknown): e is PresentWhenUnsupportedError {
  return !!e && typeof e === 'object' && (e as any).name === 'PresentWhenUnsupportedError';
}

/** Discriminates the typed backpressure error of an initiating call (see {@link BackpressureSdkError}). */
export function isBackpressureSdkError(e: unknown): e is BackpressureSdkError {
  return !!e && typeof e === 'object' && (e as any).name === 'BackpressureSdkError';
}

/** Build a {@link BackpressureSdkError} from a 429/503 response error. */
export function toBackpressureSdkError(
  err: any,
  ctx: { opId?: string; attempts?: number; exhausted?: boolean }
): BackpressureSdkError {
  const status = err?.status ?? err?.response?.status;
  const msg = err?.message || err?.title || err?.detail || `HTTP ${status} (backpressure)`;
  const bErr = new Error(msg) as BackpressureSdkError;
  bErr.name = 'BackpressureSdkError';
  bErr.status = status;
  bErr.operationId = ctx.opId;
  if (ctx.attempts !== undefined) bErr.attempts = ctx.attempts;
  if (ctx.exhausted) bErr.exhausted = true;
  for (const k of ['type', 'title', 'detail', 'instance'] as const) {
    if (err?.[k] !== undefined) bErr[k] = err[k];
  }
  if (err && typeof err === 'object') bErr.cause = err;
  // A deferred-stack error (#989) keeps the stack captured here; never read its lazy `stack`.
  if (err && typeof err === 'object' && !err[DEFERRED_STACK] && typeof err.stack === 'string') {
    bErr.stack = err.stack;
  }
  return bErr;
}

/** Discriminates the typed unknown-outcome error of a create (see {@link OutcomeUnknownSdkError}). */
export function isOutcomeUnknownSdkError(e: unknown): e is OutcomeUnknownSdkError {
  return !!e && typeof e === 'object' && (e as any).name === 'OutcomeUnknownSdkError';
}

/** Build an {@link OutcomeUnknownSdkError} from the last error of a create. */
export function toOutcomeUnknownSdkError(
  err: any,
  ctx: { opId?: string; attempts?: number }
): OutcomeUnknownSdkError {
  const status = err?.status ?? err?.response?.status;
  const base = err?.message || err?.title || err?.detail || (status ? `HTTP ${status}` : 'error');
  const oErr = new Error(
    `${ctx.opId ?? 'request'}: outcome unknown, the request may have been applied (${base})`
  ) as OutcomeUnknownSdkError;
  oErr.name = 'OutcomeUnknownSdkError';
  if (typeof status === 'number') oErr.status = status;
  oErr.operationId = ctx.opId;
  if (ctx.attempts !== undefined) oErr.attempts = ctx.attempts;
  oErr.outcomeUnknown = true;
  for (const k of ['type', 'title', 'detail', 'instance'] as const) {
    if (err?.[k] !== undefined) oErr[k] = err[k];
  }
  if (err && typeof err === 'object') oErr.cause = err;
  if (err && typeof err === 'object' && !err[DEFERRED_STACK] && typeof err.stack === 'string') {
    oErr.stack = err.stack;
  }
  return oErr;
}

// Attempt to classify any thrown value to a stable SdkError.
/**
 * Linear-time equivalent of `/Invalid .* request/i`. Error messages can come
 * from the cluster, so a backtracking regex here is a ReDoS vector (CodeQL
 * js/polynomial-redos). Matches when "invalid " occurs before a later " request".
 */
function isInvalidRequestMessage(message: unknown): boolean {
  if (typeof message !== 'string') return false;
  // `.` never matches a line terminator, so the original regex only matched
  // within a single line: evaluate each line independently.
  for (const line of message.toLowerCase().split(/[\n\r\u2028\u2029]/)) {
    const start = line.indexOf('invalid ');
    if (start !== -1 && line.lastIndexOf(' request') >= start + 'invalid '.length) return true;
  }
  return false;
}

// Keep a transport-level discriminator (e.g. TRANSPORT_POOL_EXHAUSTED) on the SDK error.
function copyNetworkCode(target: NetworkSdkError, e: any): void {
  if (typeof e?.code === 'string') target.code = e.code;
  if (e?.nonRetryable === true) target.nonRetryable = true;
}

export function normalizeError(err: unknown, ctx?: { opId?: string }): SdkError {
  if (isSdkError(err)) {
    if ((err as any)[DEFERRED_STACK]) captureDeferredStack(err as Error);
    return err as SdkError;
  }
  const e: any = err || {};
  // A failed credential lookup is classified by its type, before the message heuristics
  // below: the message of a token request that timed out contains "aborted", which must
  // not read as a cancellation by the caller.
  if (e?.name === 'CamundaAuthError') return toAuthSdkError(e);
  // Explicit cancellation (AbortController / manual cancel) classification FIRST so we don't
  // downgrade into generic NetworkSdkError.
  // An AbortError carrying an HTTP status is a transport timeout while reading an error
  // response body (see installSendTracking), not a cancellation: classify it by status.
  const abortWithStatus = e?.name === 'AbortError' && typeof e?.status === 'number';
  if (
    !abortWithStatus &&
    (e?.name === 'AbortError' ||
      e?.name === 'CancelError' ||
      e?.name === 'CancelSdkError' ||
      e?.code === 'ABORT_ERR' ||
      /aborted|abort|cancelled|canceled/i.test(e?.message || ''))
  ) {
    const cErr = new Error('Cancelled') as CancelSdkError;
    cErr.name = 'CancelSdkError';
    cErr.operationId = ctx?.opId;
    // Preserve original stack/message detail if present
    if (e?.message && !/Cancelled/i.test(e.message)) cErr.message = e.message;
    if (e?.stack) cErr.stack = e.stack;
    // Keep provenance: a post-send abort carries the send marker (see sendTracking), and a
    // cancelled job command may carry outcomeUnknown/jobKey. Dropping them would let a worker
    // treat a possibly-applied command as unsent and follow it with an automatic failJob.
    if (err && typeof err === 'object') (cErr as any).cause = err;
    if (e?.outcomeUnknown === true) (cErr as any).outcomeUnknown = true;
    if (e?.jobKey !== undefined) (cErr as any).jobKey = e.jobKey;
    return cErr;
  }
  // HTTP classification
  if (typeof e.status === 'number') {
    const msg = e.message || e.title || e.detail || `HTTP ${e.status}`;
    const httpErr = new Error(msg) as HttpSdkError;
    httpErr.name = 'HttpSdkError';
    httpErr.status = e.status;
    httpErr.operationId = ctx?.opId;
    for (const k of ['type', 'title', 'detail', 'instance'] as const) {
      if (e[k] !== undefined) httpErr[k] = e[k];
    }
    if (e.nonRetryable) (httpErr as any).nonRetryable = true;
    // preserve original stack if present
    if (e.stack && typeof e.stack === 'string') {
      httpErr.stack = e.stack;
    }
    return httpErr;
  }
  // Validation
  if (
    e?.code === 'VALIDATION_ERROR' ||
    /validation/i.test(e?.message || '') ||
    isInvalidRequestMessage(e?.message)
  ) {
    const vErr = new Error(e.message || 'Validation error') as ValidationSdkError;
    vErr.name = 'ValidationSdkError';
    vErr.side = e.side || 'request';
    vErr.operationId = e.operationId || ctx?.opId || 'unknown';
    vErr.issues = e.issues;
    if (err && typeof err === 'object') (vErr as any).cause = err;
    if (e.stack) vErr.stack = e.stack;
    return vErr;
  }
  // Auth
  if (/auth/i.test(e?.message || '') || e?.name === 'AuthError') return toAuthSdkError(e);
  // Network
  if (e?.name === 'TypeError' || /network/i.test(e?.message || '')) {
    const nErr = new Error(e.message || 'Network error') as NetworkSdkError;
    nErr.name = 'NetworkSdkError';
    nErr.cause = e;
    copyNetworkCode(nErr, e);
    if (e.stack) nErr.stack = e.stack;
    return nErr;
  }
  const unk = new Error(e?.message || 'Unknown error') as NetworkSdkError;
  unk.name = 'NetworkSdkError';
  unk.cause = e;
  copyNetworkCode(unk, e);
  if (e.stack) unk.stack = e.stack;
  return unk;
}
function toAuthSdkError(e: any): AuthSdkError {
  const aErr = new Error(e.message || 'Authentication error') as AuthSdkError;
  aErr.name = 'AuthSdkError';
  aErr.status = e.status;
  aErr.cause = e;
  if (e.stack) aErr.stack = e.stack;
  return aErr;
}

export class CamundaValidationError extends Error {
  side: 'request' | 'response';
  operationId?: string;
  summary: string;
  issues: string[];
  constructor(params: {
    side: 'request' | 'response';
    operationId?: string;
    message: string;
    summary: string;
    issues: string[];
  }) {
    super(params.message);
    this.name = 'CamundaValidationError';
    this.side = params.side;
    this.operationId = params.operationId;
    this.summary = params.summary;
    this.issues = params.issues;
  }
}

export class EventualConsistencyTimeoutError extends Error {
  code = 'CAMUNDA_SDK_EVENTUAL_TIMEOUT';
  attempts: number;
  elapsedMs: number;
  lastStatus?: number;
  lastResponseSnippet?: string;
  operationId?: string;
  constructor(params: {
    attempts: number;
    elapsedMs: number;
    lastStatus?: number;
    lastResponse?: any;
    operationId?: string;
    message?: string;
  }) {
    super(
      params.message ||
        `Eventual consistency timeout after ${params.elapsedMs}ms (${params.attempts} attempts)`
    );
    this.name = 'EventualConsistencyTimeoutError';
    this.attempts = params.attempts;
    this.elapsedMs = params.elapsedMs;
    this.lastStatus = params.lastStatus;
    this.operationId = params.operationId;
    if (params.lastResponse !== undefined) {
      try {
        const s =
          typeof params.lastResponse === 'string'
            ? params.lastResponse
            : JSON.stringify(params.lastResponse);
        this.lastResponseSnippet = s.length > 8192 ? `${s.slice(0, 8192)}…[truncated]` : s;
      } catch (_e) {
        // ignore serialization errors
      }
    }
  }
}
