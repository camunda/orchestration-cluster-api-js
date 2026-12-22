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

/**
 * Wrap fetch so a request that carried hook-supplied credentials and got a `401` is retried
 * exactly once, with headers recomputed by `refresh` (which calls the `onAuthHeaders` hooks
 * with `{ reason: 'unauthorized' }`). A second `401` is returned to the caller.
 *
 * `enabled` is checked per request: only requests the SDK authenticated through the headers
 * hooks qualify (hooks registered, auth strategy is not NONE and no custom auth provider).
 */
export function withUnauthorizedRetry(
  fetchImpl: FetchLike,
  enabled: () => boolean,
  refresh: (ctx: AuthHeadersHookContext) => Promise<Record<string, string>>,
  onRetryRequest?: (request: Request, headers: Record<string, string>) => void
): FetchLike {
  return async (input, init) => {
    // Init headers would override the refreshed ones on the retry: leave such calls alone.
    if (!(input instanceof Request) || init?.headers !== undefined || !enabled()) {
      return fetchImpl(input, init);
    }
    if (!input.headers.get('Authorization')) return fetchImpl(input, init);
    // Keep a re-sendable copy: the first attempt consumes the body.
    let spare: Request;
    try {
      spare = input.clone();
    } catch {
      return fetchImpl(input, init);
    }
    const res = await fetchImpl(input, init);
    if (res.status !== 401) return res;
    const hdrs = await refresh({ reason: 'unauthorized' });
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
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    onRetryRequest?.(retry, { Authorization: auth });
    return fetchImpl(retry, init);
  };
}
