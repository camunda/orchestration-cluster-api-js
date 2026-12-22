import type { Client } from '../gen/client/types.gen';
import { markPreSend } from './sendTracking';
import { markSdkAuthorized } from './unauthorizedRetry';

/**
 * Installs a request interceptor on the provided client that injects the Authorization
 * header using the supplied getAuthHeaders callback while auth strategy is not NONE.
 * Safe to call multiple times on fresh client instances (e.g., after reconfigure).
 *
 * `isCurrent` reports whether `client` is still the active client. A superseded client
 * (one replaced by configure()) may still send: a retry in backoff keeps the client it
 * started with. Its requests go to the old endpoint, while the auth callbacks read the
 * current configuration, so attaching them would send the new endpoint's credentials to
 * the old server. Such requests are refused, checked at every send and again after the
 * asynchronous credential lookup.
 */
export function installAuthInterceptor(
  client: Client,
  getStrategy: () => string,
  getAuthHeaders: () => Promise<Record<string, string>>,
  isCurrent: () => boolean = () => true,
  onCustomRequest?: (request: Request, headers: Record<string, string>) => void
) {
  const check = () => {
    // Refused before fetch: tagged pre-send so callers never treat it as an unknown outcome.
    if (!isCurrent()) {
      const err = new Error('client configuration changed; request refused');
      markPreSend(err);
      throw err;
    }
  };
  client.interceptors.request.use(async (request) => {
    check();
    let hdrs: Record<string, string> | undefined;
    try {
      if (getStrategy() === 'NONE') return request;
      hdrs = await getAuthHeaders();
    } catch (error) {
      // A failed lookup must not bypass the post-lookup identity check: the client may
      // have been replaced while it was pending.
      // Never sent: a status the lookup error carries (e.g. a 502 from the token endpoint)
      // is not an answer to this request, so it must not make a create's outcome unknown.
      markPreSend(error);
      check();
      // Sending the request without credentials would turn the lookup failure (e.g.
      // TOKEN_FETCH_FAILED for a wrong OAuth URL) into a misleading 401 from the cluster.
      throw error;
    }
    check();
    if (getStrategy() === 'CUSTOM') {
      // Bring-your-own auth provider: apply every returned header the request lacks.
      // Outside the swallowing try: a malformed header value must reject the request,
      // never send it without credentials.
      let out: Request;
      try {
        const h = new Headers(request.headers);
        let changed = false;
        for (const [k, v] of Object.entries(hdrs ?? {})) {
          if (typeof v === 'string' && !h.has(k)) {
            h.set(k, v);
            changed = true;
          }
        }
        // Never follow redirects with provider credentials: fetch strips Authorization on a
        // cross-origin redirect but not custom headers (e.g. X-Access-Token). A redirect fails
        // the request instead of forwarding the credentials to another origin.
        out =
          changed || request.redirect !== 'error'
            ? new Request(request, { headers: h, redirect: 'error' })
            : request;
      } catch {
        // The platform's validation error quotes the offending name or value (a credential).
        // Reject with a fixed message and no cause, so the raw input never reaches an SDK error.
        // Refused before fetch: tagged pre-send so callers never treat it as an unknown outcome.
        const err = new TypeError(
          'authProvider returned an invalid header name or value; request refused'
        );
        markPreSend(err);
        throw err;
      }
      onCustomRequest?.(out, hdrs ?? {});
      return out;
    }
    try {
      const auth = hdrs?.Authorization;
      if (auth && !request.headers.get('Authorization')) {
        const h = new Headers(request.headers);
        h.set('Authorization', auth);
        const out = new Request(request, { headers: h });
        // Record the credential this request actually carries (it may differ from the
        // current one if a refresh landed while header hooks were pending), so the fetch
        // boundary redacts exactly what was sent (#1013).
        // Headers.set trims surrounding whitespace: record the value actually installed.
        const sent = out.headers.get('Authorization') ?? auth;
        onCustomRequest?.(out, { Authorization: sent });
        markSdkAuthorized(out, sent);
        return out;
      }
    } catch {
      /* swallow to avoid breaking request flow */
    }
    return request;
  });
}
