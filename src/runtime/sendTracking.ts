// Tracks whether a request failure happened after the request was handed to fetch.
//
// A job command that fails *before* fetch is called (body serialization, request
// interceptors, URL building) was certainly not applied, so the worker should report it
// with failJob as usual. A failure after fetch was called (transport error, abort, a
// reset while reading the response) may have been applied by the broker; see
// isJobCommandOutcomeUnknown in ./retry.

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const sentRequests = new WeakSet<object>();
const sentErrors = new WeakSet<object>();
// Abort signals of calls whose request reached the request-interceptor stage. Marked
// before fetch (fail closed): a cancel after this point may have been sent.
const sentSignals = new WeakSet<object>();

/** True when a request carrying this caller signal reached the send stage. */
export function wasSignalSent(signal: unknown): boolean {
  return !!signal && typeof signal === 'object' && sentSignals.has(signal);
}

/** Wrap fetch so every request object it is called with is recorded as sent. */
export function trackSend(fetchImpl: FetchLike): FetchLike {
  return (input, init) => {
    if (input && typeof input === 'object') sentRequests.add(input);
    return fetchImpl(input, init);
  };
}

/**
 * Install an error interceptor that tags an error as "send attempted" when the request
 * that failed was handed to the tracked fetch (see {@link trackSend}).
 */
export function installSendTracking(client: any): void {
  client?.interceptors?.request?.use?.((request: unknown, opts: any) => {
    const signal = opts?.signal;
    if (signal && typeof signal === 'object') sentSignals.add(signal);
    return request;
  });
  client?.interceptors?.error?.use?.((error: any, _response: unknown, request: unknown) => {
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
