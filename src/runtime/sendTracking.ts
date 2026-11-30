// Tracks whether a request failure happened after the request was handed to fetch.
//
// A job command that fails *before* fetch is called (body serialization, request
// interceptors, URL building) was certainly not applied, so the worker should report it
// with failJob as usual. A failure after fetch was called (transport error, abort, a
// reset while reading the response) may have been applied by the broker; see
// isJobCommandOutcomeUnknown in ./retry.

import { isRequestNotSentError } from './retry';

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const sentRequests = new WeakSet<object>();
const sentErrors = new WeakSet<object>();
// Abort signals of calls whose request was handed to the tracked fetch. A cancel before
// that point (e.g. while the async auth interceptor is still fetching a token) was not sent.
const sentSignals = new WeakSet<object>();
// Final request object -> the caller's abort signal, recorded by the last request
// interceptor so the tracked fetch can mark the signal sent when it is actually invoked.
const requestSignals = new WeakMap<object, object>();

/**
 * True when a request carrying this caller signal is in flight, or its last attempt may
 * have been applied. False before the first send and during a retry backoff that follows
 * an attempt proven not applied (429, 503, connection failure before send).
 */
export function wasSignalSent(signal: unknown): boolean {
  return !!signal && typeof signal === 'object' && sentSignals.has(signal);
}

/** Wrap fetch so every request object it is called with is recorded as sent. */
export function trackSend(fetchImpl: FetchLike): FetchLike {
  return (input, init) => {
    let signal: object | undefined;
    if (input && typeof input === 'object') {
      sentRequests.add(input);
      signal = requestSignals.get(input);
      if (signal) sentSignals.add(signal);
    }
    if (!signal) return fetchImpl(input, init);
    // The signal stays "sent" only while an attempt is in flight or after an attempt whose
    // outcome is unknown. An attempt proven NOT applied (429/503 response, or a transport
    // error before the request left the client) clears it, so a cancel during the retry
    // backoff that follows is a plain not-applied cancellation, not outcome-unknown.
    const s = signal;
    return fetchImpl(input, init).then(
      (res) => {
        if (res && (res.status === 429 || res.status === 503)) sentSignals.delete(s);
        return res;
      },
      (err) => {
        if (isRequestNotSentError(err)) sentSignals.delete(s);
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
    if (
      error instanceof Error &&
      error.name !== 'AbortError' &&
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
      error &&
      typeof error === 'object' &&
      request &&
      typeof request === 'object' &&
      sentRequests.has(request)
    ) {
      sentErrors.add(error);
    }
    return error;
  });
}

/** True when the error was raised after the request was handed to fetch. */
export function wasSendAttempted(err: unknown): boolean {
  return !!err && typeof err === 'object' && sentErrors.has(err);
}

/**
 * Whether a failed job command provably never reached the broker: it got no HTTP response
 * (an error with a status was answered, so the command was sent), its outcome is not
 * unknown, and no send was attempted. Only such a command may be followed by an automatic
 * failJob.
 */
export function isProvablyUnsent(e: unknown): boolean {
  const err = e && typeof e === 'object' ? (e as any) : undefined;
  if (typeof err?.status === 'number') return false;
  if (err?.outcomeUnknown === true) return false;
  return !wasSendAttempted(e);
}
