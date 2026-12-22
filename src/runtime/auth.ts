import { type Clock, liveClock } from './clock';
import { splitPemCertificates } from './linearText';
import type { Logger } from './logger';
import { liveRandom, type RandomSource } from './random';
import { createRedactor, redactSecrets } from './secretRedaction';
import { prepareCacheDir, readSecureFile, writeSecureFile } from './secureFileCache';
import type {
  TelemetryAuthErrorEvent,
  TelemetryAuthStartEvent,
  TelemetryAuthSuccessEvent,
  TelemetryHooks,
} from './telemetry';
import { isAdmittedFetch, observeDispatcher, TransportPool } from './transportPool';
import type { AuthHeadersHookContext } from './unauthorizedRetry';
import type { CamundaConfig } from './unifiedConfiguration';
import { userAgentHeaders } from './userAgent';
import { node } from '#platform';

/** Auth error codes */
export enum CamundaAuthErrorCode {
  TOKEN_FETCH_FAILED = 'TOKEN_FETCH_FAILED',
  TOKEN_PARSE_FAILED = 'TOKEN_PARSE_FAILED',
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',
  TOKEN_REFRESH_CONFLICT = 'TOKEN_REFRESH_CONFLICT',
  OAUTH_CONFIG_MISSING = 'OAUTH_CONFIG_MISSING',
  BASIC_CREDENTIALS_MISSING = 'BASIC_CREDENTIALS_MISSING',
  BEARER_TOKEN_MISSING = 'BEARER_TOKEN_MISSING',
  MTLS_CONFIG_MISSING = 'MTLS_CONFIG_MISSING',
  MTLS_LOAD_FAILED = 'MTLS_LOAD_FAILED',
}

export class CamundaAuthError extends Error {
  constructor(
    public code: CamundaAuthErrorCode,
    message: string,
    public cause?: any
  ) {
    super(`${code}: ${message}`);
    this.name = 'CamundaAuthError';
  }
}

export interface AuthTokenCacheEntry {
  access_token: string;
  token_type?: string;
  scope?: string;
  expires_at_epoch_ms: number; // real expiry (provider exp - skew buffer)
  obtained_at_epoch_ms: number; // when fetched
  oauth_url: string;
  client_id?: string;
  audience?: string;
}

/**
 * Error that crossed the token-request boundary. Carries only `name`, `code`, HTTP `status`
 * and a credential-free message — never the original error, its properties or its cause,
 * which a user-supplied `fetch` may have populated with the request (and so the
 * `client_secret` form body). See #756.
 */
class TokenRequestError extends Error {
  code?: string;
  status?: number;
  /** Set when the failure must not be retried (e.g. transport-pool admission rejected it). */
  nonRetryable?: true;
  /** Sanitized inner errors of an `AggregateError`. */
  errors?: Array<TokenRequestError | CamundaAuthError>;
  declare cause?: unknown;
  constructor(name: string, message: string, code?: string, status?: number) {
    super(message);
    this.name = name;
    if (code !== undefined) this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/**
 * Plain snapshot of a token response. Each foreign property is read exactly once; `status`
 * is kept only if it is an integer, so nothing credential-bearing can flow into the message.
 */
async function snapshotTokenResponse(
  res: any
): Promise<{ ok: boolean; status: number | undefined; json?: unknown }> {
  const ok = res?.ok === true;
  const rawStatus: unknown = res?.status;
  const status =
    typeof rawStatus === 'number' && Number.isInteger(rawStatus) ? rawStatus : undefined;
  if (!ok) {
    // Release the pooled connection: an unread error body holds its socket, and with a small
    // CAMUNDA_SDK_HTTP_MAX_CONNECTIONS that blocks the retry and every request to the origin.
    await discardResponseBody(res);
    return { ok, status };
  }
  return { ok, status, json: await res.json() };
}

/** Upper bound on waiting for a response body cancel to settle. */
const DISCARD_BODY_TIMEOUT_MS = 1000;

/**
 * Cancels an unread response body so its pooled connection is released (issue #1037). Used on
 * every path that drops a response without reading it. Never throws.
 */
export async function discardResponseBody(res: unknown): Promise<void> {
  try {
    const body: any = (res as any)?.body;
    if (body && typeof body.cancel === 'function' && !body.locked) {
      // Bounded: cancelling one branch of a tee()'d (cloned) body waits for the other branch,
      // so an unread clone elsewhere must never hang the caller.
      const bound = liveClock.deadline(DISCARD_BODY_TIMEOUT_MS);
      try {
        await Promise.race([
          Promise.resolve(body.cancel()).catch(() => undefined),
          new Promise<void>((resolve) => {
            if (bound.signal.aborted) resolve();
            else bound.signal.addEventListener('abort', () => resolve(), { once: true });
          }),
        ]);
      } finally {
        bound.dispose();
      }
    }
  } catch {
    /* never throw */
  }
}

/**
 * Replace a raw token-request failure with a sanitized error. Every retained string is passed
 * through `redact` (value-based, all encodings). The original error is never kept: an
 * `AggregateError`'s inner errors and a `cause` are themselves sanitized recursively (bounded),
 * so their structure and messages survive without any foreign property.
 */
function sanitizeTokenRequestError(
  e: unknown,
  redact: (s: string) => string,
  own: WeakSet<object>,
  depth = 0
): TokenRequestError | CamundaAuthError {
  // Pass through only errors this request constructed itself (identity, not class): a custom
  // fetch can throw or re-throw its own CamundaAuthError/TokenRequestError carrying the body.
  if (e && typeof e === 'object' && own.has(e)) return e as TokenRequestError | CamundaAuthError;
  const raw: any = e && typeof e === 'object' ? e : undefined;
  const pick = (v: unknown, max = 100) =>
    typeof v === 'string' && v.length <= max ? v : undefined;
  let name = 'Error';
  let code: string | undefined;
  let status: number | undefined;
  let message: string;
  let inner: unknown[] | undefined;
  let rawCause: unknown;
  let hasCause = false;
  let nonRetryable = false;
  if (raw) {
    // Every access to a foreign object (including `instanceof`, which runs a Proxy's
    // getPrototypeOf trap) happens inside this try, so a hostile error cannot escape.
    try {
      const isErr = e instanceof Error;
      // Read each foreign property exactly once: a getter can return a different value
      // (e.g. a non-string whose methods throw) on a second read, after the type check.
      name = pick(raw.name) || 'Error';
      const rawCode: unknown = raw.code;
      code = pick(rawCode) ?? (typeof rawCode === 'number' ? String(rawCode) : undefined);
      const st = raw.status ?? raw.statusCode ?? raw.response?.status;
      if (typeof st === 'number' && Number.isInteger(st)) status = st;
      nonRetryable = raw.nonRetryable === true;
      const rawMessage: unknown = isErr ? raw.message : undefined;
      message = typeof rawMessage === 'string' ? rawMessage : 'non-Error value thrown';
      if (isErr && depth < 3) {
        const errs: unknown = raw.errors;
        if (Array.isArray(errs)) {
          // Copy indexed entries into a trusted array: never call a foreign `slice` or
          // iterator, which could be overridden to throw outside this guard.
          const n = Math.min(Number(errs.length) || 0, 10);
          const copy: unknown[] = [];
          for (let i = 0; i < n; i++) copy.push(errs[i]);
          inner = copy;
        }
        rawCause = raw.cause;
        hasCause = rawCause !== undefined && rawCause !== null;
      }
    } catch {
      message = 'unreadable error thrown';
      inner = undefined;
      hasCause = false;
    }
  } else {
    message = typeof e === 'string' ? e : `non-Error value thrown (${typeof e})`;
  }
  message = redact(message);
  name = redact(name);
  if (code !== undefined) code = redact(code);
  if (message.length > 500) message = `${message.slice(0, 500)}…`;
  const out = new TokenRequestError(name, message, code, status);
  if (nonRetryable) out.nonRetryable = true;
  // Never reuse `own` for nested errors: an inner error is foreign even if it is ours.
  const nested = new WeakSet<object>();
  if (inner) {
    const errors: Array<TokenRequestError | CamundaAuthError> = [];
    for (const i of inner) errors.push(sanitizeTokenRequestError(i, redact, nested, depth + 1));
    out.errors = errors;
  }
  if (hasCause) out.cause = sanitizeTokenRequestError(rawCause, redact, nested, depth + 1);
  return out;
}

/** True when the error or a (sanitized) cause is marked non-retryable. */
function isNonRetryableChain(e: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: any = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    if (cur.nonRetryable === true) return true;
    seen.add(cur);
    cur = cur.cause;
  }
  return false;
}

type HeadersHook = (
  headers: Record<string, string>,
  context?: AuthHeadersHookContext
) => Promise<Record<string, string>> | Record<string, string>;

/** Internal singleflight & state */
class OAuthManager {
  private refreshing: Promise<string> | null = null;
  private token: AuthTokenCacheEntry | null = null;
  /** The cached access token, if any (for output redaction only). */
  peekAccessToken(): string | undefined {
    return this.token?.access_token || undefined;
  }
  private readonly storageKey: string;
  private readonly isBrowser = typeof window !== 'undefined';
  private readonly session: Storage | null;
  constructor(
    private cfg: CamundaConfig,
    private logger: Logger,
    private tHooks?: TelemetryHooks,
    private correlationProvider?: () => string | undefined,
    private clock: Clock = liveClock,
    private random: RandomSource = liveRandom
  ) {
    // JSON array encoding is unambiguous: a '|' (or any char) inside one field
    // cannot shift into a neighbouring field and collide with another context.
    const hashBase = JSON.stringify([
      cfg.oauth.oauthUrl,
      cfg.oauth.clientId || '',
      cfg.tokenAudience,
      cfg.oauth.scope || '',
    ]);
    // Disk (Node): SHA-256 so unrelated credential contexts cannot collide (#732).
    // The secret is deliberately not part of the hash input.
    this.storageKey = `camunda_oauth_token_cache_${
      node
        ? node.crypto.createHash('sha256').update(hashBase).digest('hex')
        : this.simpleHash(hashBase)
    }`;
    this.session =
      this.isBrowser && typeof window.sessionStorage !== 'undefined' ? window.sessionStorage : null;
    // Load disk cache (Node) or session cache (browser)
    this.loadPersisted();
  }
  private simpleHash(s: string): string {
    let h = 0;
    for (let i = 0; i < s.length; i++) {
      h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(16);
  }
  /** Resolved, checked cache dir; null when the disk cache is disabled. */
  private diskDir: string | null | undefined;
  private cacheDir(): string | null {
    if (this.diskDir !== undefined) return this.diskDir;
    this.diskDir = null;
    const dir = this.cfg.oauth.cacheDir;
    if (!dir || !node || !this.isNode() || this.session) return null;
    try {
      const check = prepareCacheDir(node, dir);
      if (check.safe) this.diskDir = check.dir;
      else
        this.logger.warn(
          `OAuth token disk cache disabled: cache directory ${dir} is unsafe because ${check.reason}; using the in-memory cache only`
        );
    } catch (e) {
      this.logger.warn(
        `OAuth token disk cache disabled: cache directory ${dir} could not be prepared (${(e as any)?.code || (e as any)?.message || e}); using the in-memory cache only`
      );
    }
    return this.diskDir;
  }
  private cacheFileName() {
    // Always `camunda_oauth_token_cache_<64 hex>.json`: client id, audience and
    // scope are hashed, so the name is fixed-length (< 255 bytes) and portable (#740).
    return `${this.storageKey}.json`;
  }
  private diskDisabledWarned = false;
  /**
   * Turn the disk cache off for the life of this manager after a write or
   * remove failure, warning once; tokens are then kept in memory only (#740).
   */
  private disableDisk(what: string, e: unknown) {
    this.diskDir = null;
    if (this.diskDisabledWarned) return;
    this.diskDisabledWarned = true;
    this.logger.warn(
      `OAuth token disk cache disabled: ${what} (${(e as any)?.code || 'error'}); using the in-memory cache only`
    );
  }
  /**
   * Accept a cached entry only if it has the shape this SDK needs. An entry
   * written by an older SDK version with a numeric `expiry` (epoch ms) is
   * upgraded; anything else is rejected (#740).
   */
  private static normalizeEntry(raw: unknown): AuthTokenCacheEntry | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.access_token !== 'string' || !r.access_token) return null;
    const expires =
      typeof r.expires_at_epoch_ms === 'number'
        ? r.expires_at_epoch_ms
        : typeof r.expiry === 'number'
          ? r.expiry
          : undefined;
    if (expires === undefined || !Number.isFinite(expires)) return null;
    const obtained =
      typeof r.obtained_at_epoch_ms === 'number' && Number.isFinite(r.obtained_at_epoch_ms)
        ? r.obtained_at_epoch_ms
        : 0;
    return {
      ...(r as object),
      access_token: r.access_token,
      expires_at_epoch_ms: expires,
      obtained_at_epoch_ms: obtained,
      oauth_url: typeof r.oauth_url === 'string' ? r.oauth_url : '',
    } as AuthTokenCacheEntry;
  }
  private log(...args: any[]) {
    this.logger.debug(...args);
  }
  private now() {
    return this.clock.now();
  }
  private loadPersisted() {
    if (this.session) {
      try {
        const raw = this.session.getItem(this.storageKey);
        if (raw) {
          this.token = OAuthManager.normalizeEntry(JSON.parse(raw));
          if (!this.token) this.session.removeItem(this.storageKey);
        }
      } catch {
        /* ignore */
      }
    }
    const dir = this.cacheDir();
    if (dir && node) {
      const file = node.path.join(dir, this.cacheFileName());
      let discard = false;
      try {
        const res = readSecureFile(node, file);
        if (res.ok) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(res.data);
          } catch {
            parsed = undefined;
          }
          this.token = OAuthManager.normalizeEntry(parsed);
          if (!this.token) {
            discard = true;
            this.logger.warn(
              `OAuth token cache file ${file} discarded: unreadable or unknown format (written by another SDK version?)`
            );
          }
        } else if (!res.missing)
          this.logger.warn(`OAuth token cache file ${file} ignored because ${res.reason}`);
      } catch (e) {
        this.logger.warn(
          `OAuth token cache file ${file} could not be read (${(e as any)?.code || (e as any)?.name || 'error'})`
        );
      }
      if (discard) {
        try {
          // unlink removes a link itself, never its target.
          node.fs.unlinkSync(file);
        } catch (e) {
          if ((e as any)?.code !== 'ENOENT')
            this.disableDisk(`stale cache file ${file} could not be removed`, e);
        }
      }
    }
  }
  private persist() {
    if (this.token) {
      if (this.session) {
        try {
          this.session.setItem(this.storageKey, JSON.stringify(this.token));
        } catch {
          /* ignore */
        }
      } else {
        const dir = this.cacheDir();
        if (dir && node) {
          try {
            writeSecureFile(node, dir, this.cacheFileName(), JSON.stringify(this.token));
          } catch (e) {
            this.disableDisk(`token could not be written to ${dir}`, e);
          }
        }
      }
    }
  }
  private isNode() {
    return typeof process !== 'undefined' && !!process.versions?.node;
  }
  private effectiveExpiry(t: AuthTokenCacheEntry) {
    return t.expires_at_epoch_ms;
  }
  private shouldRefresh(t: AuthTokenCacheEntry) {
    const now = this.now();
    if (now < t.obtained_at_epoch_ms - 30000) {
      // clock jumped backwards
      this.log('Clock skew backwards detected; invalidating token');
      return true;
    }
    const refreshLead = 5000; // 5s lead
    return now >= this.effectiveExpiry(t) - refreshLead;
  }
  async getToken(
    fetcher: (input: RequestInfo, init?: RequestInit) => Promise<Response>
  ): Promise<string> {
    if (this.token && !this.shouldRefresh(this.token)) return this.token.access_token;
    if (this.refreshing) {
      try {
        return await this.refreshing;
      } catch (e) {
        if (this.token && !this.shouldRefresh(this.token)) return this.token.access_token; // keep old until expiry
        throw e;
      }
    }
    this.refreshing = this.fetchAndStore(fetcher).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }
  async forceRefresh(
    fetcher: (input: RequestInfo, init?: RequestInit) => Promise<Response>
  ): Promise<string> {
    this.refreshing = this.fetchAndStore(fetcher).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }
  clearCache(opts: { disk?: boolean; memory?: boolean } = { disk: true, memory: true }) {
    if (opts.memory) this.token = null;
    if (opts.disk) {
      if (this.session) {
        this.session.removeItem(this.storageKey);
      } else {
        const dir = this.cacheDir();
        try {
          // unlink removes a link itself, never its target.
          if (dir && node) node.fs.unlinkSync(node.path.join(dir, this.cacheFileName()));
        } catch (e) {
          if ((e as any)?.code !== 'ENOENT')
            this.disableDisk(`cache entry in ${dir} could not be removed`, e);
        }
      }
    }
  }
  private async fetchAndStore(
    fetcher: (input: RequestInfo, init?: RequestInit) => Promise<Response>
  ): Promise<string> {
    if (!this.cfg.oauth.clientId || !this.cfg.oauth.clientSecret)
      throw new CamundaAuthError(
        CamundaAuthErrorCode.OAUTH_CONFIG_MISSING,
        'Missing OAuth client credentials'
      );
    const body = new URLSearchParams();
    body.set('grant_type', this.cfg.oauth.grantType || 'client_credentials');
    body.set('client_id', this.cfg.oauth.clientId);
    const secret = this.cfg.oauth.clientSecret.reveal();
    body.set('client_secret', secret);
    body.set('audience', this.cfg.tokenAudience);
    if (this.cfg.oauth.scope) body.set('scope', this.cfg.oauth.scope);
    const max = this.cfg.oauth.retry.max || 5;
    const base = this.cfg.oauth.retry.baseDelayMs || 1000;
    let attempt = 0;
    let lastErr: TokenRequestError | CamundaAuthError | undefined;
    // Errors constructed by this request (safe to pass through the boundary unchanged).
    const own = new WeakSet<object>();
    const mark = <T extends object>(err: T): T => {
      own.add(err);
      return err;
    };
    // Durations are measured, not derived from the token clock: `now` below is the injected
    // clock and may be pinned, which would make an elapsed time meaningless or negative.
    const startedAt = liveClock.now();
    // Every string field of every OAuth telemetry event (endpoint URL, audience, scopes, error
    // message, retry reason) goes through value-based redaction of the client secret (all
    // encodings), the id:secret pair and any cached token: a misconfigured URL or audience, or a
    // hook that serializes the event, must never see a credential. The same snapshot redacts
    // every error of this request (`this.token` only changes on success, which returns), so
    // all strings of one error are redacted against one fixed secret set.
    const tRedact = createRedactor(
      [
        secret,
        this.token?.access_token,
        ...configuredSecretsForRedaction(this.cfg).filter((v): v is string => !!v),
      ],
      [[this.cfg.oauth.clientId, secret]]
    );
    while (attempt < max) {
      const controller = new AbortController();
      const timeout = liveClock.deadline(this.cfg.oauth.timeoutMs);
      timeout.signal.addEventListener('abort', () => controller.abort(), { once: true });
      try {
        if (attempt === 0) {
          const evt: TelemetryAuthStartEvent = {
            type: 'auth.start',
            // biome-ignore lint/plugin: telemetry event timestamp: must be real wall-clock so emitted events correlate with external logs, and never drives cadence
            ts: Date.now(),
            audience: tRedact(this.cfg.tokenAudience),
            endpoint: tRedact(this.cfg.oauth.oauthUrl),
            cache: !!this.token,
            correlationId: this.correlationProvider?.(),
          };
          try {
            this.tHooks?.authStart?.(evt);
          } catch {
            /* ignore */
          }
        }
        this.logger.debug(`OAuth token attempt ${attempt + 1}/${max}`);
        const res = await fetcher(this.cfg.oauth.oauthUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            ...userAgentHeaders(this.cfg.userAgent),
          },
          body: body.toString(),
          signal: controller.signal,
        });
        timeout.dispose();
        // Snapshot the foreign response once into plain, validated values before any error
        // handling: a getter that changes between reads (or a non-numeric status) must never
        // reach the trusted, unsanitized error path below. Any throw here is sanitized.
        const snap = await snapshotTokenResponse(res);
        if (!snap.ok) {
          const st = snap.status;
          throw mark(
            new TokenRequestError(
              'Error',
              st === undefined ? 'HTTP error' : `HTTP ${st}`,
              undefined,
              st
            )
          );
        }
        const json: any = snap.json;
        if (!json.access_token || !json.expires_in)
          throw mark(
            new CamundaAuthError(
              CamundaAuthErrorCode.TOKEN_PARSE_FAILED,
              'Missing access_token or expires_in in response'
            )
          );
        const now = this.now();
        const lifetimeMs = json.expires_in * 1000;
        const skewBuffer = Math.max(30000, Math.floor(lifetimeMs * 0.05));
        const entry: AuthTokenCacheEntry = {
          access_token: json.access_token,
          token_type: json.token_type,
          scope: json.scope,
          obtained_at_epoch_ms: now,
          expires_at_epoch_ms: now + lifetimeMs - skewBuffer,
          oauth_url: this.cfg.oauth.oauthUrl,
          client_id: this.cfg.oauth.clientId,
          audience: this.cfg.tokenAudience,
        };
        this.token = entry;
        this.persist();
        this.logger.info(
          'Token fetched; effective expiry (s)=',
          Math.round((entry.expires_at_epoch_ms - now) / 1000)
        );
        try {
          const evt: TelemetryAuthSuccessEvent = {
            type: 'auth.success',
            // biome-ignore lint/plugin: telemetry event timestamp: must be real wall-clock so emitted events correlate with external logs, and never drives cadence
            ts: Date.now(),
            audience: tRedact(this.cfg.tokenAudience),
            endpoint: tRedact(this.cfg.oauth.oauthUrl),
            cached: false,
            durationMs: liveClock.now() - startedAt,
            expiresInSec: Math.round((entry.expires_at_epoch_ms - now) / 1000),
            scopes: entry.scope ? tRedact(String(entry.scope)).split(/\s+/) : undefined,
            correlationId: this.correlationProvider?.(),
          };
          this.tHooks?.authSuccess?.(evt);
        } catch {
          /* ignore */
        }
        return entry.access_token;
      } catch (e: any) {
        timeout.dispose();
        // Boundary: never keep the raw error — it may hold the request body (#756).
        // Value-based: the secret, the id:secret pair (Basic client auth) and any cached token.
        lastErr = sanitizeTokenRequestError(e, tRedact, own);
        attempt++;
        // A non-retryable failure (FAIL_FAST pool rejection, BLOCK wait expired) stops here:
        // retrying after a backoff would defeat FAIL_FAST and extend a bounded wait.
        if (attempt >= max || isNonRetryableChain(lastErr)) break;
        const delay = base * 2 ** (attempt - 1);
        const jitter = delay * 0.2 * (this.random.next() - 0.5); // +/-10%
        const sleep = delay + jitter;
        try {
          // Emit retry event (domain auth) with computed next delay
          this.tHooks?.retry?.({
            type: 'retry',
            // biome-ignore lint/plugin: telemetry event timestamp: must be real wall-clock so emitted events correlate with external logs, and never drives cadence
            ts: Date.now(),
            attempt,
            nextDelayMs: Math.round(sleep),
            reason: tRedact(lastErr?.message || 'error'),
            domain: 'auth',
            correlationId: this.correlationProvider?.(),
          });
        } catch {
          /* ignore */
        }
        await this.clock.sleep(sleep);
      }
    }
    try {
      const evt: TelemetryAuthErrorEvent = {
        type: 'auth.error',
        // biome-ignore lint/plugin: telemetry event timestamp: must be real wall-clock so emitted events correlate with external logs, and never drives cadence
        ts: Date.now(),
        audience: tRedact(this.cfg.tokenAudience),
        endpoint: tRedact(this.cfg.oauth.oauthUrl),
        durationMs: liveClock.now() - startedAt,
        status: lastErr instanceof TokenRequestError ? lastErr.status : undefined,
        message: tRedact(lastErr?.message || 'error'),
        correlationId: this.correlationProvider?.(),
      };
      this.tHooks?.authError?.(evt);
    } catch {
      /* ignore */
    }
    throw new CamundaAuthError(
      CamundaAuthErrorCode.TOKEN_FETCH_FAILED,
      `Failed to fetch token after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${lastErr?.message || 'error'}`,
      lastErr
    );
  }
}

class BasicAuthManager {
  private token: string;
  constructor(cfg: CamundaConfig) {
    const u = cfg.auth.basic?.username?.trim();
    const p = cfg.auth.basic?.password?.reveal().trim();
    if (!u || !p)
      throw new CamundaAuthError(
        CamundaAuthErrorCode.BASIC_CREDENTIALS_MISSING,
        'Missing basic auth username or password'
      );
    if (typeof Buffer !== 'undefined') {
      this.token = Buffer.from(`${u}:${p}`).toString('base64');
    } else {
      // browser fallback
      this.token = btoa(`${u}:${p}`);
    }
  }
  getHeader() {
    return `Basic ${this.token}`;
  }
}

export interface AuthFacade {
  getAuthHeaders(context?: AuthHeadersHookContext): Promise<Record<string, string>>;
  forceRefresh(): Promise<string | undefined>;
  /** Whether any `onAuthHeaders` hook is registered. */
  hasHeadersHooks?(): boolean;
  clearCache(opts?: { disk?: boolean; memory?: boolean }): void;
  registerHeadersHook(h: HeadersHook): void;
  /** test-only helper */
  debug__setTokenExpiry?(epochMs: number): void;
}

/** Facade -> reader of its current bearer token, kept off the public interface. */
const facadeTokenReaders = new WeakMap<object, () => string | undefined>();

/** The bearer token a facade currently holds (undefined if none), for output redaction. */
export function currentAccessTokenForRedaction(facade: AuthFacade): string | undefined {
  try {
    return facadeTokenReaders.get(facade)?.();
  } catch {
    return undefined;
  }
}

/** Per-config cache: a file-loaded mTLS key is read once per configuration, not per request. */
const configuredSecretsCache = new WeakMap<object, string[]>();
/**
 * The exact mTLS key material handed to the HTTPS agent, per config. The agent keeps this
 * snapshot for its lifetime, so it must be redacted even if the key file later changes or
 * disappears.
 */
const loadedMtlsKeys = new WeakMap<object, string>();

/**
 * Every form of an mTLS private key that can appear in foreign text: the whole PEM, the PEM
 * with CRLF line endings, its base64 body joined without line breaks, and each body line
 * (an error can quote part of the key, including a short final line). Header/footer lines are not secret and are skipped.
 */
function pemSecretForms(pem: string): string[] {
  const out = [pem, pem.trim()];
  const lines = pem.split(/\r?\n/).map((l) => l.trim());
  out.push(lines.join('\r\n'));
  const body = lines.filter((l) => l && !/^-----/.test(l) && !/^[A-Za-z-]+:/.test(l));
  if (body.length) out.push(body.join(''));
  for (const l of body) out.push(l);
  return out.filter((v) => v.length > 0);
}

/**
 * The configured credentials (OAuth client secret, Basic password, mTLS private key — inline
 * or file-loaded — and its passphrase), for redaction from HTTP error messages only. Lives here
 * because auth.ts is the only module allowed to `reveal()`. Never throws.
 */
export function configuredSecretsForRedaction(cfg: CamundaConfig): (string | undefined)[] {
  const cached = cfg && typeof cfg === 'object' ? configuredSecretsCache.get(cfg) : undefined;
  if (cached) return cached;
  const out: string[] = [];
  const add = (f: () => string | undefined) => {
    try {
      const v = f();
      if (typeof v === 'string' && v) out.push(v);
    } catch {
      /* unavailable credential: nothing to redact */
    }
  };
  add(() => cfg.oauth?.clientSecret?.reveal());
  add(() => cfg.auth?.basic?.password?.reveal());
  add(() => cfg.auth?.bearer?.token?.reveal());
  add(() => cfg.mtls?.keyPassphrase?.reveal());
  // `id:secret` pairs travel base64-encoded (HTTP Basic, OAuth client auth); the base64 of the
  // pair need not contain any encoded form of the secret alone, so redact the pair itself too.
  add(() => {
    const s = cfg.oauth?.clientSecret?.reveal();
    return s ? `${cfg.oauth?.clientId ?? ''}:${s}` : undefined;
  });
  add(() => {
    const s = cfg.auth?.basic?.password?.reveal();
    return s ? `${cfg.auth?.basic?.username ?? ''}:${s}` : undefined;
  });
  const keys: string[] = [];
  try {
    const inline = cfg.mtls?.key?.reveal();
    if (inline) keys.push(inline);
  } catch {
    /* ignore */
  }
  try {
    if (cfg.mtls?.keyPath && node) keys.push(node.fs.readFileSync(cfg.mtls.keyPath, 'utf8'));
  } catch {
    /* unreadable key file: the agent could not have sent it either */
  }
  try {
    const loaded = cfg && typeof cfg === 'object' ? loadedMtlsKeys.get(cfg) : undefined;
    if (loaded && !keys.includes(loaded)) keys.push(loaded);
  } catch {
    /* ignore */
  }
  for (const k of keys) out.push(...pemSecretForms(k));
  try {
    if (cfg && typeof cfg === 'object') configuredSecretsCache.set(cfg, out);
  } catch {
    /* ignore */
  }
  return out;
}

type FetchLike = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

/** TLS material (PEM strings) read from the mTLS / custom-CA configuration. */
export interface MtlsMaterial {
  cert?: string;
  key?: string;
  ca?: string;
  passphrase?: string;
}

/**
 * One resolved TLS material object per configuration: the REST dispatcher and the Falcon
 * WebSocket (issue #873) both use exactly this object, so the two transports never drift.
 */
const mtlsMaterials = new WeakMap<object, MtlsMaterial | null>();
/** One dispatcher per configuration, shared by the REST client, workers and the OAuth manager. */
const httpDispatchers = new WeakMap<object, object | null>();
/** The kernel transport pool admitting the calls of each dispatcher (issue #1071). */
const transportPools = new WeakMap<object, TransportPool>();

/**
 * Returns the configured mTLS / custom-CA material (inline PEM wins over a path), or
 * undefined when none is configured, outside Node, or when it cannot be loaded (a warning is
 * logged once per configuration). Never throws.
 */
export function getMtlsMaterial(cfg: CamundaConfig, logger?: Logger): MtlsMaterial | undefined {
  if (!cfg.mtls || !node || typeof process === 'undefined' || !process.versions?.node)
    return undefined;
  const known = mtlsMaterials.get(cfg);
  if (known !== undefined) return known ?? undefined;
  let result: MtlsMaterial | null = null;
  try {
    const { fs } = node;
    const material: MtlsMaterial = {};
    // Inline PEM wins; otherwise read from the configured path.
    const pem = (inline?: string, path?: string) =>
      inline || (path ? fs.readFileSync(path, 'utf8') : inline);
    if (cfg.mtls.cert || cfg.mtls.certPath) material.cert = pem(cfg.mtls.cert, cfg.mtls.certPath);
    if (cfg.mtls.key || cfg.mtls.keyPath)
      material.key = pem(cfg.mtls.key?.reveal(), cfg.mtls.keyPath);
    if (typeof material.key === 'string' && material.key) {
      // Seed redaction with the exact snapshot the transports retain; drop any cache computed
      // from a different read of the key file.
      loadedMtlsKeys.set(cfg, material.key);
      configuredSecretsCache.delete(cfg);
    }
    if (cfg.mtls.ca || cfg.mtls.caPath) material.ca = pem(cfg.mtls.ca, cfg.mtls.caPath);
    if (cfg.mtls.keyPassphrase) material.passphrase = cfg.mtls.keyPassphrase.reveal();
    warnWeakMtlsKeys(material, logger);
    if (material.cert || material.key || material.ca) result = Object.freeze(material);
  } catch (e) {
    logMtlsFailure(cfg, e, logger);
  }
  try {
    mtlsMaterials.set(cfg, result);
  } catch {
    /* ignore */
  }
  return result ?? undefined;
}

function logMtlsFailure(cfg: CamundaConfig, e: unknown, logger?: Logger): void {
  // Only a redacted message is logged: the raw error may echo key material.
  try {
    const m: unknown = (e as any)?.message;
    logger?.warn(
      'Failed to create mTLS dispatcher – proceeding without mTLS',
      redactSecrets(typeof m === 'string' ? m : 'unknown error', [
        cfg.mtls?.key?.reveal(),
        cfg.mtls?.keyPassphrase?.reveal(),
      ])
    );
  } catch {
    /* never throw */
  }
}

/**
 * Returns the client's single undici dispatcher (issue #1037): an explicit connection pool
 * (CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS, CAMUNDA_SDK_HTTP_MAX_CONNECTIONS) carrying the
 * configured mTLS / custom-CA material, if any. One per configuration, so the REST client, every
 * worker and the OAuth token fetches share one pool. Undefined outside Node. Node's global
 * `fetch` ignores an `https.Agent` passed as `agent`; settings only apply via `dispatcher`
 * (issue #836).
 */
/** True when two configurations would build an identical dispatcher (pool + TLS settings). */
function sameTransportSettings(a: CamundaConfig, b: CamundaConfig): boolean {
  const pa = a.httpPool;
  const pb = b.httpPool;
  if (pa?.keepAliveTimeoutMs !== pb?.keepAliveTimeoutMs) return false;
  if (pa?.maxConnections !== pb?.maxConnections) return false;
  if (pa?.overflow !== pb?.overflow || pa?.maxWaitMs !== pb?.maxWaitMs) return false;
  const ma = a.mtls;
  const mb = b.mtls;
  if (!ma || !mb) return !ma && !mb;
  return (
    ma.cert === mb.cert &&
    ma.ca === mb.ca &&
    ma.certPath === mb.certPath &&
    ma.keyPath === mb.keyPath &&
    ma.caPath === mb.caPath &&
    ma.key?.reveal() === mb.key?.reveal() &&
    ma.keyPassphrase?.reveal() === mb.keyPassphrase?.reveal()
  );
}

/**
 * On reconfiguration, carries the previous configuration's dispatcher (and its TLS material)
 * over to the new configuration when the pool and TLS settings are unchanged, so a
 * `configure()` that only touches e.g. logging keeps one Agent per client: in-flight long polls
 * and new requests then share one connection limit. When the settings differ the new
 * configuration builds its own Agent; the old one is left to finish its in-flight requests
 * and closes its idle sockets after the keep-alive timeout (it is never force-closed, since
 * in-flight requests may still hold it). Never throws.
 */
export function carryHttpDispatcher(
  prev: CamundaConfig,
  next: CamundaConfig,
  logger?: Logger
): void {
  try {
    if (prev === next || !sameTransportSettings(prev, next)) return;
    if (!httpDispatchers.has(prev) || httpDispatchers.has(next)) return;
    const m = next.mtls;
    if (m && (m.certPath || m.keyPath || m.caPath) && mtlsMaterials.has(prev)) {
      // Same paths do not mean same files: a certificate, key or CA rotated in place must
      // produce a new Agent. Re-read the files for `next` and carry only when they match.
      const before = mtlsMaterials.get(prev) ?? undefined;
      const after = getMtlsMaterial(next, logger);
      if (
        before?.cert !== after?.cert ||
        before?.key !== after?.key ||
        before?.ca !== after?.ca ||
        before?.passphrase !== after?.passphrase
      )
        return;
    }
    if (mtlsMaterials.has(prev) && !mtlsMaterials.has(next)) {
      mtlsMaterials.set(next, mtlsMaterials.get(prev) as MtlsMaterial | null);
      const key = loadedMtlsKeys.get(prev);
      if (key !== undefined) loadedMtlsKeys.set(next, key);
    }
    httpDispatchers.set(next, httpDispatchers.get(prev) as object | null);
  } catch {
    /* never throw */
  }
}

export function getHttpDispatcher(cfg: CamundaConfig, logger?: Logger): object | undefined {
  if (!node || typeof process === 'undefined' || !process.versions?.node) return undefined;
  const known = httpDispatchers.get(cfg);
  if (known !== undefined) return known ?? undefined;
  let dispatcher: object | null = null;
  const material = cfg.mtls ? getMtlsMaterial(cfg, logger) : undefined;
  const pool = cfg.httpPool;
  const keepAlive = pool?.keepAliveTimeoutMs;
  const max = pool?.maxConnections;
  // The kernel's transport pool admits every call and sizes the connection pool from the
  // in-flight cap (issue #1071). 0 or negative: no cap, no admission (undici's default pool).
  const admission =
    typeof max === 'number' && max > 0
      ? new TransportPool({
          cap: max,
          overflow: pool?.overflow === 'FAIL_FAST' ? 'failFast' : 'block',
          maxWaitMs: typeof pool?.maxWaitMs === 'number' ? pool.maxWaitMs : 600_000,
          logger,
        })
      : undefined;
  try {
    dispatcher = node.createDispatcher(material ? { ...material } : undefined, {
      keepAliveTimeoutMs: typeof keepAlive === 'number' && keepAlive > 0 ? keepAlive : 45_000,
      connections: admission ? admission.connections : null,
    });
    if (dispatcher && admission) {
      transportPools.set(dispatcher, admission);
      observeDispatcher(admission, dispatcher);
    }
  } catch (e) {
    if (material) logMtlsFailure(cfg, e, logger);
    else logger?.warn('Failed to create HTTP connection pool – using the default dispatcher');
  }
  try {
    httpDispatchers.set(cfg, dispatcher);
  } catch {
    /* ignore */
  }
  return dispatcher ?? undefined;
}

/**
 * Describes a key that falls short of CNSA 1.0 (EC P-256 or smaller, RSA under 3072 bits),
 * or undefined when the key is acceptable or of another type. Never throws.
 */
function weakKeyDescription(key: {
  asymmetricKeyType?: string;
  asymmetricKeyDetails?: { modulusLength?: number; namedCurve?: string };
}): string | undefined {
  const type = key.asymmetricKeyType;
  const d = key.asymmetricKeyDetails || {};
  if (type === 'ec') {
    const c = d.namedCurve;
    if (c === 'prime256v1' || c === 'secp256k1' || c === 'secp224r1' || c === 'prime192v1')
      return `EC ${c === 'prime256v1' ? 'P-256' : c}`;
    return undefined;
  }
  if ((type === 'rsa' || type === 'rsa-pss') && typeof d.modulusLength === 'number') {
    if (d.modulusLength < 3072) return `RSA-${d.modulusLength}`;
  }
  return undefined;
}

/**
 * CNSA 1.0 advisory: logs ONE warning when user-supplied mTLS material (client key, client
 * certificate or CA certificates) holds an EC P-256 key or an RSA key under 3072 bits. Never
 * rejects the material and never changes TLS behaviour (issue #851).
 */
function warnWeakMtlsKeys(
  material: { cert?: string; key?: string; ca?: string; passphrase?: string },
  logger?: Logger
): void {
  if (!logger || !node) return;
  const found: string[] = [];
  const note = (what: string, k: any) => {
    try {
      const w = weakKeyDescription(k);
      if (w) found.push(`${what}: ${w}`);
    } catch {
      /* ignore */
    }
  };
  const { crypto } = node;
  try {
    if (material.key)
      note(
        'client key',
        crypto.createPrivateKey({ key: material.key, passphrase: material.passphrase })
      );
  } catch {
    /* unparsable or encrypted key: the TLS layer reports real problems */
  }
  // Include OpenSSL TRUSTED CERTIFICATE blocks: Node's X509Certificate and TLS accept them.
  const certs = splitPemCertificates;
  const inspect = (what: string, pem: string | undefined) => {
    for (const c of certs(pem)) {
      try {
        const x = new crypto.X509Certificate(c);
        note(`${what} (${x.subject.replace(/\n/g, ', ')})`, x.publicKey);
      } catch {
        /* ignore */
      }
    }
  };
  inspect('client certificate', material.cert);
  inspect('CA certificate', material.ca);
  if (found.length)
    // One short argument per finding: the output redactor caps each string's length (as low
    // as ~150 chars with a large RSA mTLS key configured) and truncates longer ones, which
    // would swallow a single long message.
    logger.warn(
      'mTLS material uses keys weaker than CNSA 1.0:',
      ...found,
      'Recommended: ECDSA P-384 or RSA-3072+ for client keys and private CAs.',
      'Chrome distrusts ECDSA P-256 CA keys from 2027-03-15.',
      'The SDK still uses this material unchanged.'
    );
}

/**
 * Wraps a fetch so every request carries the client's shared dispatcher (connection pool plus
 * any mTLS / custom-CA material). Returns `base` unchanged outside Node. A missing `base` means
 * global fetch.
 */
export function withHttpDispatcher<F extends FetchLike | undefined>(
  cfg: CamundaConfig,
  base: F,
  logger?: Logger
): F extends undefined ? FetchLike | undefined : FetchLike {
  const dispatcher = getHttpDispatcher(cfg, logger);
  if (!dispatcher) return base as any;
  const f: FetchLike = base ?? ((i, init) => fetch(i, init));
  const send: FetchLike = (input, init) => f(input, { ...(init || {}), dispatcher } as RequestInit);
  const admission = transportPools.get(dispatcher);
  // Only the platform fetch has the undici socket reuse race the yield covers; a caller's own
  // fetch is called without an extra turn.
  return (admission ? admission.wrapFetch(send, { yieldBeforeReuse: !base }) : send) as any;
}

export function createAuthFacade(
  config: CamundaConfig,
  opts?: {
    fetch?: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
    logger?: Logger;
    telemetryHooks?: TelemetryHooks;
    correlationProvider?: () => string | undefined;
    clock?: Clock;
    random?: RandomSource;
  }
): AuthFacade {
  const cfg = config;
  const noop: Logger = {
    level: () => 'silent',
    setLevel: () => {},
    setTransport: () => {},
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
    trace: () => {},
    silly: () => {},
    code: () => {},
    scope: () => noop,
  };
  const authLogger = (opts?.logger || noop).scope('auth');
  const tHooks = opts?.telemetryHooks;
  const hooks: HeadersHook[] = [];
  let oauth: OAuthManager | null = null;
  let basic: BasicAuthManager | null = null;
  if (cfg.auth.strategy === 'OAUTH')
    oauth = new OAuthManager(
      cfg,
      authLogger.scope('oauth'),
      tHooks,
      opts?.correlationProvider,
      opts?.clock ?? liveClock,
      opts?.random ?? liveRandom
    );
  else if (cfg.auth.strategy === 'BASIC') basic = new BasicAuthManager(cfg);
  let bearerHeader: string | null = null;
  if (cfg.auth.strategy === 'BEARER') {
    const t = cfg.auth.bearer?.token?.reveal().trim();
    if (!t) {
      throw new CamundaAuthError(
        CamundaAuthErrorCode.BEARER_TOKEN_MISSING,
        'CAMUNDA_AUTH_STRATEGY=BEARER requires CAMUNDA_BEARER_TOKEN to be set'
      );
    }
    bearerHeader = `Bearer ${t}`;
  }
  const fetcher = (input: RequestInfo, init?: RequestInit) =>
    opts?.fetch ? opts.fetch(input, init) : fetch(input, init);
  // Shared pool + mTLS / custom CA: applied as an undici dispatcher (issues #836, #1037).
  // A client's own fetch already admits each call and applies the dispatcher: wrapping it
  // again would take a second permit for one token request (deadlock at a cap of 1).
  const withAgent = isAdmittedFetch(opts?.fetch)
    ? fetcher
    : withHttpDispatcher(cfg, fetcher, authLogger);
  const facade: AuthFacade = {
    async getAuthHeaders(context?: AuthHeadersHookContext) {
      const h: Record<string, string> = {};
      if (oauth) h.Authorization = `Bearer ${await oauth.getToken(withAgent)}`;
      else if (basic) h.Authorization = basic.getHeader();
      else if (bearerHeader) h.Authorization = bearerHeader;
      let acc = h;
      for (const hook of hooks) {
        acc = context ? await hook(acc, context) : await hook(acc);
      }
      return acc;
    },
    async forceRefresh() {
      if (oauth) return oauth.forceRefresh(withAgent);
      return undefined;
    },
    clearCache(opts) {
      if (oauth) oauth.clearCache(opts);
    },
    registerHeadersHook(h) {
      hooks.push(h);
    },
    hasHeadersHooks() {
      return hooks.length > 0;
    },
    debug__setTokenExpiry(epochMs: number) {
      // biome-ignore lint/complexity/useLiteralKeys: bracket notation bypasses TS private access check
      if (oauth && oauth['token']) {
        (oauth as any).token.expires_at_epoch_ms = epochMs;
      }
    },
  };
  facadeTokenReaders.set(facade, () => oauth?.peekAccessToken());
  return facade;
}
// (No default singleton export; auth is instance-scoped via Camunda constructor.)
