import { inheritRequestSignal, markPreSend } from './sendTracking';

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

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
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
    if (!sentAuth) return fetchImpl(input, init);
    // Keep a re-sendable copy: the first attempt consumes the body.
    let spare: Request;
    try {
      spare = input.clone();
    } catch {
      return fetchImpl(input, init);
    }
    const res = await fetchImpl(input, init);
    if (res.status !== 401) return res;
    // Never look up (or send) the current credentials for a superseded client's request.
    if (!opts.isCurrent()) {
      await discard(res);
      throw refused();
    }
    let hdrs: Record<string, string>;
    try {
      hdrs = await opts.refresh({ reason: 'unauthorized' }, sentAuth);
    } catch (e) {
      // Release the rejected response: an unread body would hold its connection.
      await discard(res);
      throw e;
    }
    const auth = hdrs?.Authorization;
    if (typeof auth !== 'string' || !auth) return res;
    let retry: Request;
    try {
      const h = new Headers(spare.headers);
      h.set('Authorization', auth);
      retry = new Request(spare, { headers: h });
    } catch {
      return res;
    }
    // Release the rejected response before sending again.
    await discard(res);
    // The client may have been replaced while the refresh was pending.
    if (!opts.isCurrent()) throw refused();
    // Carry the caller's signal over, so cancellation, the lease-cutoff send guard and
    // sent-tracking apply to the retry exactly as to the first attempt.
    inheritRequestSignal(input, retry);
    opts.onRetryRequest?.(retry, { Authorization: auth });
    return fetchImpl(retry, init);
  };
}
