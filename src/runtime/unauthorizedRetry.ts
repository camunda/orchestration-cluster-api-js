import { discardResponseBody } from './auth';
import { inheritRequestSignal, markAnswered, markPreSend, markResend } from './sendTracking';

/**
 * Requests whose Authorization header was injected by the SDK's auth interceptor (mapped to
 * the injected value). Only these qualify for the 401 retry: a caller-supplied Authorization
 * header selects its own identity and must never be replaced by the hook's credential.
 */
const sdkAuthorized = new WeakMap<object, string>();

/** Record that the SDK injected `auth` into `request`. @internal */
export function markSdkAuthorized(request: object, auth: string): void {
  sdkAuthorized.set(request, auth);
}

type FetchLike = (input: any, init?: any) => Promise<Response>;

/** Context passed to an `onAuthHeaders` hook. */
export interface AuthHeadersHookContext {
  /**
   * Why the hook is being called again. `'unauthorized'`: the server rejected the headers
   * of the previous attempt with a `401`; return refreshed credentials (e.g. force a token
   * refresh). The request is retried once with the result.
   */
  reason: 'unauthorized';
}

export interface UnauthorizedRetryOptions {
  /** Checked per request: only requests the SDK authenticated through the headers hooks qualify. */
  enabled: () => boolean;
  /**
   * Whether the client this fetch belongs to is still the active one. A superseded client's
   * request targets the old endpoint, so it must never receive the current credentials.
   */
  isCurrent: () => boolean;
  /**
   * Recompute the headers (calls the `onAuthHeaders` hooks with `{ reason: 'unauthorized' }`).
   * `sentAuthorization` is the credential the rejected attempt carried: keep it redacted
   * while the refresh runs.
   */
  refresh: (
    ctx: AuthHeadersHookContext,
    sentAuthorization: string
  ) => Promise<Record<string, string>>;
  onRetryRequest?: (request: Request, headers: Record<string, string>) => void;
}

// Bounded: an unread clone held elsewhere must never hang the retry or the error path.
const discard = (res: Response): Promise<void> => discardResponseBody(res);

/** A body-less stand-in for a released 401, keeping its status and headers. */
function bodiless(res: Response): Response {
  return new Response(null, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/** Cancel an unused tee branch so it never keeps buffering the body. */
function release(req: Request | undefined): void {
  try {
    void req?.body?.cancel().catch(() => {});
  } catch {
    /* already locked or consumed */
  }
}

/**
 * Only bodies that are cheap to hold twice qualify: none, or a JSON/text payload. Streaming
 * uploads (multipart deployments, documents) keep bounded-memory streaming and get no retry.
 */
function replayable(req: Request): boolean {
  if (req.body === null) return true;
  const ct = (req.headers.get('Content-Type') ?? '').toLowerCase();
  return /^(application\/([\w.+-]*\+)?json|text\/)/.test(ct);
}

function refused(): Error {
  const err = new Error('client configuration changed; request refused');
  markPreSend(err);
  return err;
}

/**
 * Wrap fetch so a request that carried hook-supplied credentials and got a `401` is retried
 * exactly once, with headers recomputed by `refresh`. A second `401` is returned to the caller.
 *
 * Wrap it AROUND the send-tracking fetch: the retry then goes through the same cancellation,
 * send-guard (lease cutoff) and sent-tracking checks as any other attempt.
 */
export function withUnauthorizedRetry(
  fetchImpl: FetchLike,
  opts: UnauthorizedRetryOptions
): FetchLike {
  return async (input, init) => {
    // Init headers would override the refreshed ones on the retry: leave such calls alone.
    if (!(input instanceof Request) || init?.headers !== undefined || !opts.enabled()) {
      return fetchImpl(input, init);
    }
    const sentAuth = input.headers.get('Authorization');
    // Only credentials the SDK injected itself: never replace a caller-supplied header.
    if (!sentAuth || sdkAuthorized.get(input) !== sentAuth) return fetchImpl(input, init);
    if (!replayable(input)) return fetchImpl(input, init);
    // Keep a re-sendable copy: the first attempt consumes the body.
    let spare: Request;
    try {
      spare = input.clone();
    } catch {
      return fetchImpl(input, init);
    }
    let res: Response;
    try {
      res = await fetchImpl(input, init);
    } catch (e) {
      release(spare);
      throw e;
    }
    if (res.status !== 401) {
      release(spare);
      return res;
    }
    // A 401 proves this attempt was not applied: a cancel while refreshing is not outcome-unknown.
    markAnswered(input);
    // From here on every exit except the resend releases the spare body.
    let used = false;
    try {
      // Never look up (or send) the current credentials for a superseded client's request.
      if (!opts.isCurrent()) {
        await discard(res);
        throw refused();
      }
      // Release the rejected body before refreshing: a refresh that needs a pooled connection
      // (e.g. a token renewal on the same origin) must not wait for this one.
      const rejected = bodiless(res);
      await discard(res);
      let hdrs: Record<string, string>;
      try {
        hdrs = await opts.refresh({ reason: 'unauthorized' }, sentAuth);
      } catch (e) {
        // The server answered this request (401) and nothing was re-sent: not an unknown outcome.
        markPreSend(e);
        throw e;
      }
      const auth = hdrs?.Authorization;
      if (typeof auth !== 'string' || !auth) return rejected;
      let retry: Request;
      try {
        const h = new Headers(spare.headers);
        h.set('Authorization', auth);
        retry = new Request(spare, { headers: h });
        // The guard treats this as a retry: lease cutoff, fence and activation gate apply.
        markResend(retry);
      } catch {
        return rejected;
      }
      // The client may have been replaced while the refresh was pending.
      if (!opts.isCurrent()) throw refused();
      // Carry the caller's signal over, so cancellation, the lease-cutoff send guard and
      // sent-tracking apply to the retry exactly as to the first attempt.
      inheritRequestSignal(input, retry);
      // Record the normalized value actually sent (Headers trims surrounding whitespace).
      const sent = retry.headers.get('Authorization') ?? auth;
      markSdkAuthorized(retry, sent);
      opts.onRetryRequest?.(retry, { Authorization: sent });
      used = true;
      return await fetchImpl(retry, init);
    } finally {
      if (!used) release(spare);
    }
  };
}
