// Tracks whether a request failure happened after the request was handed to fetch.
//
// A job command that fails *before* fetch is called (body serialization, request
// interceptors, URL building) was certainly not applied, so the worker should report it
// with failJob as usual. A failure after fetch was called (transport error, abort, a
// reset while reading the response) may have been applied by the broker; see
// isJobCommandOutcomeUnknown in ./retry.

import { isRequestNotSentError, markRedirectFailure } from './retry';

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const sentRequests = new WeakSet<object>();
const sentErrors = new WeakSet<object>();
// Abort signals of calls whose request was handed to the tracked fetch. A cancel before
// that point (e.g. while the async auth interceptor is still fetching a token) was not sent.
const sentSignals = new WeakSet<object>();
// Final request object -> the caller's abort signal, recorded by the last request
// interceptor so the tracked fetch can mark the signal sent when it is actually invoked.
const requestSignals = new WeakMap<object, object>();
// Caller signals that have already been handed to fetch at least once (retries follow).
const attemptedSignals = new WeakSet<object>();
// Caller signals for which some earlier attempt had an unknown outcome (5xx other than 503,
// or a transport error after send). A later attempt proven not applied does not clear it.
const uncertainSignals = new WeakSet<object>();
// Caller signal -> HTTP status of its latest answered attempt (headers received).
const lastStatus = new WeakMap<object, number>();
// Caller signal -> a check run immediately before a retry reaches the transport (after every
// request interceptor, including authentication). A non-undefined result is thrown instead
// of sending, so a job-command retry cannot cross its lease cutoff while interceptors wait.
const sendGuards = new WeakMap<object, (resend?: boolean) => Error | undefined>();
// Requests re-sent inside one attempt by a fetch wrapper (the 401 retry). Their guard runs
// as for a retry, so they cannot cross the lease cutoff or bypass the activation gate.
const resendRequests = new WeakSet<object>();
// Requests answered with a response proving they were not applied (a 401 before its resend).
const answeredRequests = new WeakSet<object>();

/** Mark `req` as an in-attempt resend of an earlier request. @internal */
export function markResend(req: unknown): void {
  if (req && typeof req === 'object') resendRequests.add(req);
}
// Errors raised before the request could reach the transport (e.g. a failed credential
// lookup in the auth interceptor). A status they carry is not an HTTP answer to this request.
const preSendErrors = new WeakSet<object>();
// AbortErrors raised by the transport after send while the caller's signal was NOT aborted
// (e.g. a body-read timeout on a successful response): not a caller cancellation.
const transportAborts = new WeakSet<object>();

function chainHas(set: WeakSet<object>, err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    if (set.has(cur)) return true;
    seen.add(cur);
    cur = (cur as any).cause;
  }
  return false;
}

/**
 * Record that this error was raised before the request was handed to the transport.
 * @internal
 */
export function markPreSend(err: unknown): void {
  if (err && typeof err === 'object') preSendErrors.add(err);
}

/** True when the error (or a wrapped cause) was raised before the request was sent. */
export function wasPreSendError(err: unknown): boolean {
  return chainHas(preSendErrors, err);
}

/** True when the error is a transport abort after send, not a caller cancellation. */
export function isTransportAbort(err: unknown): boolean {
  return chainHas(transportAborts, err);
}

// Errors a send guard returned. The request they reject never reached the transport.
const guardRejections = new WeakSet<object>();
// Request copies made below the tracked fetch (e.g. withUserAgent's header clone) -> the
// request the tracked fetch was called with, so the send markers and guard follow the copy.
const requestOrigins = new WeakMap<object, object>();

/**
 * Record that `copy` is a clone of `original` made on its way to the transport, so the
 * caller's signal, send guard and send markers keep applying to it.
 * @internal
 */
export function aliasRequest(original: unknown, copy: unknown): void {
  if (!original || typeof original !== 'object' || !copy || typeof copy !== 'object') return;
  const root = requestOrigins.get(original) ?? original;
  requestOrigins.set(copy, root);
  const sig = requestSignals.get(original);
  if (sig) requestSignals.set(copy, sig);
  // A clone of a resend is still a resend: the guard run on the copy (e.g. after pool
  // admission) must apply the resend rules, not the first-attempt ones.
  if (resendRequests.has(original)) resendRequests.add(copy);
}

/**
 * Mark an error as raised before the request reached the transport by a layer below the
 * tracked fetch (e.g. transport-pool admission rejected it or it was cancelled while queued):
 * the tracked fetch then clears the send markers it set for this attempt.
 * @internal
 */
export function markUnsent(err: unknown): void {
  if (err && typeof err === 'object') {
    guardRejections.add(err);
    preSendErrors.add(err);
  }
}

/**
 * Withdraw this attempt's "sent" markers while a layer below the tracked fetch holds the
 * request back (transport-pool admission). Returns a function that restores them once the
 * request is actually dispatched. Uncertainty from earlier attempts is kept.
 * @internal
 */
export function deferSend(input: unknown): () => void {
  if (!input || typeof input !== 'object') return () => {};
  const root = requestOrigins.get(input) ?? input;
  const sig = requestSignals.get(input) ?? requestSignals.get(root);
  const hadRequest = sentRequests.delete(root);
  const hadSignal = sig ? sentSignals.delete(sig) : false;
  return () => {
    if (hadRequest) sentRequests.add(root);
    if (hadSignal && sig) sentSignals.add(sig);
  };
}

function runGuard(callerSignal: object | undefined, input?: unknown): Error | undefined {
  const resend = !!input && typeof input === 'object' && resendRequests.has(input);
  const err = callerSignal ? sendGuards.get(callerSignal)?.(resend) : undefined;
  if (err && typeof err === 'object') {
    guardRejections.add(err);
    // The guarded request never reached the transport, so the guard error is not evidence
    // that this request was applied. Uncertainty from an earlier attempt is kept by the
    // retry loop (earlierAttemptMayHaveApplied / uncertainSignals), not by this error.
    preSendErrors.add(err);
  }
  return err;
}

/**
 * Re-run the send guard for this request at the transport boundary. A fetch wrapper that
 * awaits before calling the transport (telemetry reading the request body preview) calls
 * this right before its inner fetch, so a retry cannot cross the lease cutoff during that
 * wait. Throws the guard's error; the request is then reported as not sent.
 * @internal
 */
export function recheckSendGuard(input: unknown): void {
  const callerSignal = input && typeof input === 'object' ? requestSignals.get(input) : undefined;
  const err = runGuard(callerSignal, input);
  if (err) throw err;
}

/**
 * Register (or clear, with `undefined`) a check run immediately before each request carrying
 * this caller signal reaches the transport. When it returns an error, that error is thrown
 * instead of sending; the request is not marked sent.
 * @internal
 */
export function setSendGuard(
  signal: unknown,
  guard: ((resend?: boolean) => Error | undefined) | undefined
): void {
  if (!signal || typeof signal !== 'object') return;
  if (guard) sendGuards.set(signal, guard);
  else sendGuards.delete(signal);
}

/**
 * True when a request carrying this caller signal is in flight, or its last attempt may
 * have been applied. False before the first send and during a retry backoff that follows
 * an attempt proven not applied (429, 503, connection failure before send).
 */
export function wasSignalSent(signal: unknown): boolean {
  return (
    !!signal &&
    typeof signal === 'object' &&
    (sentSignals.has(signal) || uncertainSignals.has(signal))
  );
}

/**
 * Associate `to` with the caller signal of `from`, so a request rebuilt and re-sent by a fetch
 * wrapper (e.g. the 401 retry) is guarded and tracked like the original.
 * @internal
 */
export function inheritRequestSignal(from: unknown, to: unknown): void {
  if (!from || typeof from !== 'object' || !to || typeof to !== 'object') return;
  const s = requestSignals.get(from);
  if (s) requestSignals.set(to, s);
}

/**
 * Record that `req` was answered with a response proving it was not applied (e.g. a 401), so a
 * cancel while a fetch wrapper awaits (the 401 refresh) is not reported as outcome-unknown.
 * Uncertainty left by an earlier attempt of the same call is kept.
 * @internal
 */
export function markAnswered(req: unknown): void {
  if (req && typeof req === 'object') answeredRequests.add(req);
  const s = req && typeof req === 'object' ? requestSignals.get(req) : undefined;
  if (s) sentSignals.delete(s);
}

/** Wrap fetch so every request object it is called with is recorded as sent. */
export function trackSend(fetchImpl: FetchLike): FetchLike {
  return (input, init) => {
    // A retry whose caller already cancelled (e.g. during a 429/503 backoff) must not reach
    // the transport: a fetch that ignores abort could otherwise apply a command the caller
    // has already reported as not applied. Only retries are guarded, so a first attempt
    // still reaches fetch (which observes the aborted signal itself).
    const callerSignal: any =
      input && typeof input === 'object' ? requestSignals.get(input) : undefined;
    if (callerSignal?.aborted && attemptedSignals.has(callerSignal)) {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      // Never handed to the transport: record it so a cancelled retry is not fenced as unknown.
      markPreSend(abortErr);
      return Promise.reject(abortErr);
    }
    const guardErr = runGuard(callerSignal, input);
    if (guardErr) {
      markPreSend(guardErr);
      return Promise.reject(guardErr);
    }
    // An earlier attempt still marked sent was answered (headers arrived, not 429/503) but is
    // being retried, e.g. its body failed to read: it may have been applied. Keep that as
    // uncertainty, so withdrawing this attempt's markers while it is queued (deferSend) does
    // not make a cancel look not-applied.
    // A 4xx answer (e.g. a 401 retried after a token refresh) was rejected: not uncertain.
    if (
      callerSignal &&
      attemptedSignals.has(callerSignal) &&
      sentSignals.has(callerSignal) &&
      (lastStatus.get(callerSignal) ?? 0) < 400
    ) {
      uncertainSignals.add(callerSignal);
    }
    if (callerSignal) attemptedSignals.add(callerSignal);
    let signal: object | undefined;
    if (input && typeof input === 'object') {
      sentRequests.add(input);
      signal = requestSignals.get(input);
      if (signal) sentSignals.add(signal);
    }
    // Primitive rejections cannot be tagged as sent (see installSendTracking), which would
    // let a worker send a follow-up failJob for a command that may have been applied.
    // A fetch may also throw synchronously (before any promise exists); route that through
    // the same path so it is tagged as sent too.
    const asError = (err: unknown): unknown =>
      err !== null && typeof err === 'object'
        ? err
        : new Error(`Transport error: ${String(err)}`, { cause: err });
    const call = (): Promise<Response> => {
      let p: Promise<Response>;
      try {
        p = Promise.resolve(fetchImpl(input, init));
      } catch (err) {
        return Promise.reject(asError(err));
      }
      return p.catch((err: unknown) => {
        const e = asError(err);
        markRedirectFailure(e, input);
        throw e;
      });
    };
    if (!signal) return call();
    // The signal stays "sent" only while an attempt is in flight or after an attempt whose
    // outcome is unknown. An attempt proven NOT applied (429/503 response, or a transport
    // error before the request left the client) clears it, so a cancel during the retry
    // backoff that follows is a plain not-applied cancellation, not outcome-unknown.
    const s = signal;
    return call().then(
      (res) => {
        if (res && typeof res.status === 'number') lastStatus.set(s, res.status);
        if (res && (res.status === 429 || res.status === 503)) sentSignals.delete(s);
        else if (res && res.status >= 500) uncertainSignals.add(s);
        return res;
      },
      (err) => {
        if (err && typeof err === 'object' && guardRejections.has(err)) {
          // Stopped by a late guard check (recheckSendGuard): never reached the transport.
          sentSignals.delete(s);
          if (input && typeof input === 'object') sentRequests.delete(input);
          throw err;
        }
        if (isRequestNotSentError(err)) sentSignals.delete(s);
        else uncertainSignals.add(s);
        throw err;
      }
    );
  };
}

/**
 * Install an error interceptor that tags an error as "send attempted" when the request
 * that failed was handed to the tracked fetch (see {@link trackSend}), and a request
 * interceptor that associates the final request with the caller's abort signal.
 *
 * Install it AFTER every interceptor that may replace the request (e.g. the auth
 * interceptor, which returns a new Request), so the association is made on the request
 * object fetch actually receives.
 */
export function installSendTracking(client: any): void {
  client?.interceptors?.request?.use?.((request: unknown, opts: any) => {
    const signal = opts?.signal;
    if (signal && typeof signal === 'object' && request && typeof request === 'object') {
      requestSignals.set(request, signal);
    }
    return request;
  });
  client?.interceptors?.error?.use?.((error: any, response: any, request: unknown) => {
    // An error response whose body could not be read (response.text() rejected) surfaces
    // as the read error itself; keep the HTTP status so 429/503 are still retried and a
    // 404 is still classified as not-found, rather than an unknown transport failure.
    // An AbortError is kept statusless only when the caller cancelled (SDK cancellation); a
    // transport's own timeout firing while the body is read must keep the known status.
    const callerSignal: any =
      request && typeof request === 'object' ? requestSignals.get(request) : undefined;
    if (
      error instanceof Error &&
      !(error.name === 'AbortError' && (callerSignal === undefined || callerSignal.aborted)) &&
      (error as any).status === undefined &&
      response &&
      typeof response === 'object' &&
      typeof response.status === 'number' &&
      response.ok === false
    ) {
      try {
        (error as any).status = response.status;
      } catch {
        /* non-extensible error */
      }
    }
    if (
      error instanceof Error &&
      error.name === 'AbortError' &&
      callerSignal !== undefined &&
      !callerSignal.aborted &&
      request &&
      typeof request === 'object' &&
      sentRequests.has(request)
    ) {
      // The caller did not cancel: the transport aborted after send (e.g. a body-read
      // timeout on a 2xx response), so the outcome is unknown, not cancelled.
      transportAborts.add(error);
    }
    if (
      error &&
      typeof error === 'object' &&
      request &&
      typeof request === 'object' &&
      sentRequests.has(request)
    ) {
      // A transport failure proven pre-send (ECONNREFUSED, ENOTFOUND, ...) never reached the
      // broker, unless an earlier attempt of the same call already had an unknown outcome.
      const sig = requestSignals.get(request);
      const earlierUncertain = sig !== undefined && uncertainSignals.has(sig);
      // The request was answered as not applied (401) and this error was raised before its
      // resend reached the transport (pool admission, lease guard, refresh failure): no
      // attempt of this call may have been applied, unless an earlier one was uncertain.
      const answeredThenUnsent = answeredRequests.has(request) && chainHas(preSendErrors, error);
      if ((!isRequestNotSentError(error) && !answeredThenUnsent) || earlierUncertain) {
        sentErrors.add(error);
      }
    }
    return error;
  });
}

/** True when the error was raised after the request was handed to fetch. */
export function wasSendAttempted(err: unknown): boolean {
  // Follow the `cause` chain: error normalization and retries wrap the original error, and
  // the send evidence recorded on it must survive the wrapping.
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    if (sentErrors.has(cur)) return true;
    seen.add(cur);
    cur = (cur as any).cause;
  }
  return false;
}

/**
 * Whether a failed job command provably never reached the broker: it got no HTTP response
 * (an error with a status was answered, so the command was sent), its outcome is not
 * unknown, and no send was attempted. Only such a command may be followed by an automatic
 * failJob.
 */
export function isProvablyUnsent(e: unknown): boolean {
  // Evidence on any wrapped `cause` counts: normalization must not erase it.
  const seen = new Set<unknown>();
  let cur: any = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    if (typeof cur.status === 'number') return false;
    if (cur.outcomeUnknown === true) return false;
    seen.add(cur);
    cur = cur.cause;
  }
  return !wasSendAttempted(e);
}

/**
 * True when one failed attempt of an operation may have been applied by the broker: its
 * outcome is already unknown, it failed after it may have been sent without an HTTP
 * response, or it was answered with a 5xx other than 503 (which does not prove rejection).
 * Retry layers fold this into the final error so the uncertainty is never lost.
 */
export function attemptMayHaveApplied(e: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: any = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    if (cur.outcomeUnknown === true) return true;
    if (preSendErrors.has(cur)) return false;
    const status = cur.status ?? cur.response?.status;
    if (typeof status === 'number') return status >= 500 && status !== 503;
    seen.add(cur);
    cur = cur.cause;
  }
  return !isProvablyUnsent(e);
}
