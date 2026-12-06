import type { Logger } from './logger';
import { redactSecrets } from './secretRedaction';
import {
  type NodeBuiltins,
  prepareCacheDir,
  readSecureFile,
  writeSecureFile,
} from './secureFileCache';
import type {
  TelemetryAuthErrorEvent,
  TelemetryAuthStartEvent,
  TelemetryAuthSuccessEvent,
  TelemetryHooks,
} from './telemetry';
import type { CamundaConfig } from './unifiedConfiguration';
import { userAgentHeaders } from './userAgent';

/**
 * Node built-ins for the token disk cache, or undefined outside Node (browser).
 * Loaded with require, like the rest of this file on this branch.
 */
const node: NodeBuiltins | undefined = (() => {
  if (typeof process === 'undefined' || !process.versions?.node) return undefined;
  try {
    return {
      fs: require('node:fs'),
      path: require('node:path'),
      os: require('node:os'),
      crypto: require('node:crypto'),
    };
  } catch {
    return undefined;
  }
})();

/** Auth error codes */
export enum CamundaAuthErrorCode {
  TOKEN_FETCH_FAILED = 'TOKEN_FETCH_FAILED',
  TOKEN_PARSE_FAILED = 'TOKEN_PARSE_FAILED',
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',
  TOKEN_REFRESH_CONFLICT = 'TOKEN_REFRESH_CONFLICT',
  OAUTH_CONFIG_MISSING = 'OAUTH_CONFIG_MISSING',
  BASIC_CREDENTIALS_MISSING = 'BASIC_CREDENTIALS_MISSING',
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
  if (!ok) return { ok, status };
  return { ok, status, json: await res.json() };
}

/** Replace a raw token-request failure with a sanitized error. `secrets` are redacted from the message. */
function sanitizeTokenRequestError(
  e: unknown,
  secrets: string[],
  own: WeakSet<object>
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
      const rawMessage: unknown = isErr ? raw.message : undefined;
      message = typeof rawMessage === 'string' ? rawMessage : 'non-Error value thrown';
    } catch {
      message = 'unreadable error thrown';
    }
  } else {
    message = typeof e === 'string' ? e : `non-Error value thrown (${typeof e})`;
  }
  // Every retained string (message, name, code) gets the same redaction, which never throws.
  const redact = (v: string): string => redactSecrets(v, secrets);
  message = redact(message);
  name = redact(name);
  if (code !== undefined) code = redact(code);
  if (message.length > 500) message = `${message.slice(0, 500)}…`;
  return new TokenRequestError(name, message, code, status);
}

type HeadersHook = (
  headers: Record<string, string>
) => Promise<Record<string, string>> | Record<string, string>;

/** Internal singleflight & state */
class OAuthManager {
  private refreshing: Promise<string> | null = null;
  private token: AuthTokenCacheEntry | null = null;
  private readonly storageKey: string;
  private readonly isBrowser = typeof window !== 'undefined';
  private readonly session: Storage | null;
  constructor(
    private cfg: CamundaConfig,
    private logger: Logger,
    private tHooks?: TelemetryHooks,
    private correlationProvider?: () => string | undefined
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
    return `${this.storageKey}.json`;
  }
  private log(...args: any[]) {
    this.logger.debug(...args);
  }
  private now() {
    return Date.now();
  }
  private loadPersisted() {
    if (this.session) {
      try {
        const raw = this.session.getItem(this.storageKey);
        if (raw) {
          this.token = JSON.parse(raw);
        }
      } catch {
        /* ignore */
      }
    }
    const dir = this.cacheDir();
    if (dir && node) {
      const file = node.path.join(dir, this.cacheFileName());
      try {
        const res = readSecureFile(node, file);
        if (res.ok) this.token = JSON.parse(res.data);
        else if (!res.missing)
          this.logger.warn(`OAuth token cache file ${file} ignored because ${res.reason}`);
      } catch (e) {
        this.logger.warn(
          `OAuth token cache file ${file} could not be read (${(e as any)?.code || (e as any)?.name || 'error'})`
        );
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
            this.logger.warn(
              `OAuth token could not be written to the disk cache in ${dir} (${(e as any)?.code || 'error'})`
            );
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
        } catch {
          /*ignore*/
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
    while (attempt < max) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.cfg.oauth.timeoutMs);
      try {
        if (attempt === 0) {
          const evt: TelemetryAuthStartEvent = {
            type: 'auth.start',
            ts: Date.now(),
            audience: this.cfg.tokenAudience,
            endpoint: this.cfg.oauth.oauthUrl,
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
        clearTimeout(timeout);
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
            ts: Date.now(),
            audience: this.cfg.tokenAudience,
            endpoint: this.cfg.oauth.oauthUrl,
            cached: false,
            durationMs: Date.now() - now,
            expiresInSec: Math.round((entry.expires_at_epoch_ms - now) / 1000),
            scopes: entry.scope ? String(entry.scope).split(/\s+/) : undefined,
            correlationId: this.correlationProvider?.(),
          };
          this.tHooks?.authSuccess?.(evt);
        } catch {
          /* ignore */
        }
        return entry.access_token;
      } catch (e: any) {
        clearTimeout(timeout);
        // Boundary: never keep the raw error — it may hold the request body (#756).
        lastErr = sanitizeTokenRequestError(
          e,
          [secret, ...configuredSecretsForRedaction(this.cfg)].filter(
            (v): v is string => typeof v === 'string' && v.length > 0
          ),
          own
        );
        attempt++;
        if (attempt >= max) break;
        const delay = base * 2 ** (attempt - 1);
        const jitter = delay * 0.2 * (Math.random() - 0.5); // +/-20%
        const sleep = delay + jitter;
        try {
          // Emit retry event (domain auth) with computed next delay
          this.tHooks?.retry?.({
            type: 'retry',
            ts: Date.now(),
            attempt,
            nextDelayMs: Math.round(sleep),
            reason: lastErr?.message || 'error',
            domain: 'auth',
            correlationId: this.correlationProvider?.(),
          });
        } catch {
          /* ignore */
        }
        await new Promise((r) => setTimeout(r, sleep));
      }
    }
    try {
      const evt: TelemetryAuthErrorEvent = {
        type: 'auth.error',
        ts: Date.now(),
        audience: this.cfg.tokenAudience,
        endpoint: this.cfg.oauth.oauthUrl,
        durationMs: 0,
        status: lastErr instanceof TokenRequestError ? lastErr.status : undefined,
        message: lastErr?.message || 'error',
        correlationId: this.correlationProvider?.(),
      };
      this.tHooks?.authError?.(evt);
    } catch {
      /* ignore */
    }
    throw new CamundaAuthError(
      CamundaAuthErrorCode.TOKEN_FETCH_FAILED,
      `Failed to fetch token after ${max} attempts: ${lastErr?.message || 'error'}`,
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
  getAuthHeaders(): Promise<Record<string, string>>;
  forceRefresh(): Promise<string | undefined>;
  clearCache(opts?: { disk?: boolean; memory?: boolean }): void;
  registerHeadersHook(h: HeadersHook): void;
  /** test-only helper */
  debug__setTokenExpiry?(epochMs: number): void;
}

/**
 * The exact mTLS private key handed to the HTTPS agent, per config. The agent keeps this
 * snapshot for its lifetime, so it is redacted even if the key file later changes.
 */
const loadedMtlsKeys = new WeakMap<object, string>();

/**
 * Every form of a PEM private key that can appear in foreign text: the whole PEM (as given,
 * trimmed, and with CRLF line endings), its base64 body joined without line breaks, and each
 * body line (an error can quote part of the key). Header/footer lines are not secret.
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
  add(() => cfg.mtls?.keyPassphrase?.reveal());
  const keys: string[] = [];
  try {
    const inline = cfg.mtls?.key?.reveal();
    if (inline) keys.push(inline);
  } catch {
    /* ignore */
  }
  try {
    const loaded = cfg && typeof cfg === 'object' ? loadedMtlsKeys.get(cfg) : undefined;
    if (loaded && !keys.includes(loaded)) keys.push(loaded);
  } catch {
    /* ignore */
  }
  for (const k of keys) out.push(...pemSecretForms(k));
  return out;
}

type FetchLike = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

/** One TLS dispatcher per configuration, shared by the REST client and the OAuth manager. */
const mtlsDispatchers = new WeakMap<object, object | null>();

/**
 * Returns the undici dispatcher carrying the configured mTLS / custom-CA material, or
 * undefined when none is configured (or outside Node). Node's global `fetch` ignores an
 * `https.Agent` passed as `agent`; TLS settings only take effect via `dispatcher` (issue #836).
 */
export function getMtlsDispatcher(cfg: CamundaConfig, logger?: Logger): object | undefined {
  if (!cfg.mtls || !node || typeof process === 'undefined' || !process.versions?.node)
    return undefined;
  const known = mtlsDispatchers.get(cfg);
  if (known !== undefined) return known ?? undefined;
  let dispatcher: object | null = null;
  try {
    const { fs } = node;
    const material: { cert?: string; key?: string; ca?: string; passphrase?: string } = {};
    // Inline PEM wins; otherwise read from the configured path.
    const pem = (inline?: string, path?: string) =>
      inline || (path ? fs.readFileSync(path, 'utf8') : inline);
    if (cfg.mtls.cert || cfg.mtls.certPath) material.cert = pem(cfg.mtls.cert, cfg.mtls.certPath);
    if (cfg.mtls.key || cfg.mtls.keyPath)
      material.key = pem(cfg.mtls.key?.reveal(), cfg.mtls.keyPath);
    if (typeof material.key === 'string' && material.key) {
      // Seed redaction with the exact snapshot the dispatcher retains; drop any cache computed
      // from a different read of the key file.
      loadedMtlsKeys.set(cfg, material.key);
      configuredSecretsCache.delete(cfg);
    }
    if (cfg.mtls.ca || cfg.mtls.caPath) material.ca = pem(cfg.mtls.ca, cfg.mtls.caPath);
    if (cfg.mtls.keyPassphrase) material.passphrase = cfg.mtls.keyPassphrase.reveal();
    if (material.cert || material.key || material.ca)
      dispatcher = node.createTlsDispatcher(material);
  } catch (e) {
    // Only a redacted message is logged: the raw error may echo key material.
    let msg = 'unknown error';
    try {
      const m: unknown = (e as any)?.message;
      if (typeof m === 'string') msg = m;
    } catch {
      /* ignore */
    }
    logger?.warn(
      'Failed to create mTLS dispatcher – proceeding without mTLS',
      redactSecrets(msg, [cfg.mtls.key?.reveal(), cfg.mtls.keyPassphrase?.reveal()])
    );
  }
  try {
    mtlsDispatchers.set(cfg, dispatcher);
  } catch {
    /* ignore */
  }
  return dispatcher ?? undefined;
}

/**
 * Wraps a fetch so every request carries the configured mTLS / custom-CA dispatcher. Returns
 * `base` unchanged when no TLS material is configured. A missing `base` means global fetch.
 */
export function withMtlsDispatcher<F extends FetchLike | undefined>(
  cfg: CamundaConfig,
  base: F,
  logger?: Logger
): F extends undefined ? FetchLike | undefined : FetchLike {
  const dispatcher = getMtlsDispatcher(cfg, logger);
  if (!dispatcher) return base as any;
  const f: FetchLike = base ?? ((i, init) => fetch(i, init));
  return ((input: RequestInfo, init?: RequestInit) =>
    f(input, { ...(init || {}), dispatcher } as RequestInit)) as any;
}

export function createAuthFacade(
  config: CamundaConfig,
  opts?: {
    fetch?: (input: RequestInfo, init?: RequestInit) => Promise<Response>;
    logger?: Logger;
    telemetryHooks?: TelemetryHooks;
    correlationProvider?: () => string | undefined;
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
    oauth = new OAuthManager(cfg, authLogger.scope('oauth'), tHooks, opts?.correlationProvider);
  else if (cfg.auth.strategy === 'BASIC') basic = new BasicAuthManager(cfg);
  const fetcher = (input: RequestInfo, init?: RequestInit) =>
    opts?.fetch ? opts.fetch(input, init) : fetch(input, init);
<<<<<<< HEAD
  // mTLS: if in Node and mtls config present, create https.Agent and augment fetch with agent option.
  let nodeAgent: any = null;
  if (cfg.mtls && typeof process !== 'undefined' && process.versions?.node) {
    try {
      const fs = require('node:fs');

      const https = require('node:https');
      const material: any = {};
      // Inline PEM wins; otherwise read from the configured path.
      const pem = (inline?: string, path?: string) =>
        inline || (path ? fs.readFileSync(path, 'utf8') : inline);
      if (cfg.mtls.cert || cfg.mtls.certPath) material.cert = pem(cfg.mtls.cert, cfg.mtls.certPath);
      if (cfg.mtls.key || cfg.mtls.keyPath)
        material.key = pem(cfg.mtls.key?.reveal(), cfg.mtls.keyPath);
      // Seed redaction with the exact key snapshot the agent retains (file-loaded keys included).
      if (typeof material.key === 'string' && material.key) loadedMtlsKeys.set(cfg, material.key);
      if (cfg.mtls.ca || cfg.mtls.caPath) material.ca = pem(cfg.mtls.ca, cfg.mtls.caPath);
      if (cfg.mtls.keyPassphrase) material.passphrase = cfg.mtls.keyPassphrase.reveal();
      nodeAgent = new https.Agent(material);
      // Expose for request layer reuse without import cycles.
      try {
        (globalThis as any).__CAMUNDA_MTLS_AGENT = nodeAgent;
      } catch {}
    } catch (e) {
      authLogger.warn(
        'Failed to create mTLS agent – proceeding without mTLS',
        (e as any)?.message || e
      );
    }
  }
  const withAgent = async (input: RequestInfo, init?: RequestInit) => {
    if (nodeAgent) {
      // @ts-ignore Node fetch agent injection
      return fetcher(input, { ...(init || {}), agent: nodeAgent });
    }
    return fetcher(input, init);
  };
  return {
=======
  // mTLS / custom CA: applied as an undici dispatcher (issue #836).
  const withAgent = withMtlsDispatcher(cfg, fetcher, authLogger);
  const facade: AuthFacade = {
>>>>>>> 09981083e4 (fix: apply mTLS and custom CA via an undici dispatcher (#838))
    async getAuthHeaders() {
      const h: Record<string, string> = {};
      if (oauth) h.Authorization = `Bearer ${await oauth.getToken(withAgent)}`;
      else if (basic) h.Authorization = basic.getHeader();
      let acc = h;
      for (const hook of hooks) {
        acc = await hook(acc);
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
    debug__setTokenExpiry(epochMs: number) {
      // biome-ignore lint/complexity/useLiteralKeys: bracket notation bypasses TS private access check
      if (oauth && oauth['token']) {
        (oauth as any).token.expires_at_epoch_ms = epochMs;
      }
    },
  };
}
// (No default singleton export; auth is instance-scoped via Camunda constructor.)
