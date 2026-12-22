// Unified configuration hydration rebuilt on top of configSchema + typed-env.
// Single source of truth: configSchema.ts (SCHEMA)
// Responsibilities kept: precedence, conditional requirements, validation grammar,
// strict parsing (booleans, ints), secrets redaction, aggregated errors.

import { createEnv } from '../vendor/typed-env/index.js';
import { liveClock } from './clock';
import {
  aliases as aliasesMeta,
  allKeys,
  defaultValue,
  type EnvOverrides,
  type EnvVarKey,
  isSecret,
  requiredWhen as requiredWhenMeta,
  SCHEMA,
  schemaEntry,
} from './configSchema';
import { isSecretLike, Secret, secretInputToString } from './secret';
import { node } from '#platform';

export type AuthStrategy = 'NONE' | 'OAUTH' | 'BASIC' | 'BEARER';
export type ValidationMode = 'none' | 'warn' | 'strict' | 'fanatical';

export interface Warning {
  key?: string;
  code: WarningCode;
  message: string;
  details?: any; // future-proof details for machine processing
}

export enum WarningCode {
  DEPRECATED = 'DEPRECATED',
}

export interface ConfigErrorDetail {
  key?: string;
  code: ConfigErrorCode;
  message: string;
  details?: any;
}

export enum ConfigErrorCode {
  CONFIG_MISSING_REQUIRED = 'CONFIG_MISSING_REQUIRED',
  CONFIG_INVALID_ENUM = 'CONFIG_INVALID_ENUM',
  CONFIG_INVALID_BOOLEAN = 'CONFIG_INVALID_BOOLEAN',
  CONFIG_INVALID_INTEGER = 'CONFIG_INVALID_INTEGER',
  CONFIG_INVALID_VALUE = 'CONFIG_INVALID_VALUE',
  CONFIG_INVALID_VALIDATION_SYNTAX = 'CONFIG_INVALID_VALIDATION_SYNTAX',
}

export class CamundaConfigurationError extends Error {
  public readonly errors: ConfigErrorDetail[];
  constructor(errors: ConfigErrorDetail[]) {
    const msg = errors.map((e) => `${e.code}${e.key ? `(${e.key})` : ''}: ${e.message}`).join('\n');
    super(msg);
    this.name = 'CamundaConfigurationError';
    this.errors = errors;
  }
}

// (Legacy SPEC removed; use SCHEMA in configSchema.ts)

// Public type helpers for constructing flat env-style override objects
// (Legacy flat config types removed; use EnvOverrides and EnvVarKey instead.)

// Resulting strongly typed config
export interface CamundaConfig {
  restAddress: string;
  // True when CAMUNDA_REST_ADDRESS_EXACT opted the restAddress out of /v2 normalization:
  // the address is used verbatim, so any trailing /v2 is user-supplied, not SDK-appended.
  restAddressExact: boolean;
  tokenAudience: string;
  defaultTenantId: string; // branded at usage sites as TenantId
  /**
   * Tenants job workers activate for: CAMUNDA_TENANT_IDS split on commas, untrimmed (workers
   * trim entries and drop blanks). Empty when unset.
   */
  tenantIds: string[]; // branded at usage sites as TenantId
  httpRetry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number }; // generic HTTP operation retry policy
  /** Node connection pool of the client's shared undici Agent (issue #1037). */
  httpPool: {
    keepAliveTimeoutMs: number;
    maxConnections: number;
    /** Over the in-flight cap: wait (BLOCK, up to maxWaitMs) or fail at once (issue #1071). */
    overflow?: 'BLOCK' | 'FAIL_FAST';
    maxWaitMs?: number;
  };
  /**
   * Retry initiating calls on 429/503 (CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE, default
   * false: fail fast with a BackpressureSdkError).
   */
  initiationRetryBackpressure: boolean;
  /**
   * Initiation limiter knobs (CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT / _OVERFLOW / _MAX_WAIT_MS).
   * maxInFlight 0 (default) disables the limiter; invalid values fall back to the defaults.
   */
  initiationLimiter: { maxInFlight: number; overflow: 'failFast' | 'block'; maxWaitMs: number };
  /**
   * Retry non-idempotent creates after an unknown outcome (CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME,
   * default false: no retry, OutcomeUnknownSdkError).
   */
  retryUnknownOutcome: boolean;
  /** Job-command retry rule for unfenced failJob/throwJobError (issue #744). */
  jobCommandRetry: {
    unfencedFailAndError: 'off' | 'within-lease';
    leaseMarginMs: number;
  };
  backpressure: {
    enabled: boolean;
    profile: string; // BALANCED | CONSERVATIVE | AGGRESSIVE | LEGACY
    observeOnly: boolean; // LEGACY profile semantics (collect signals, no gating)
    initialMax: number;
    softFactor: number;
    severeFactor: number;
    recoveryIntervalMs: number;
    recoveryStep: number;
    decayQuietMs: number;
    floor: number;
    severeThreshold: number;
    maxWaiters: number;
    healthyRecoveryMultiplier: number;
    unlimitedAfterHealthyMs: number;
  };
  oauth: {
    clientId?: string;
    clientSecret?: Secret;
    oauthUrl: string;
    grantType: string;
    scope?: string;
    timeoutMs: number;
    retry: { max: number; baseDelayMs: number };
    cacheDir?: string;
  };
  auth: {
    strategy: AuthStrategy;
    basic?: { username?: string; password?: Secret };
    bearer?: { token?: Secret };
  };
  validation: {
    req: ValidationMode;
    res: ValidationMode;
    raw: string; // normalized raw spec for reproducibility
  };
  logLevel: 'silent' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  /** Application user agent appended after the SDK identifier (CAMUNDA_USER_AGENT). */
  userAgent?: string;
  eventual?: { pollDefaultMs: number };
  // authVerbose removed (pre-release cleanup)
  mtls?: {
    cert?: string;
    key?: Secret;
    ca?: string;
    keyPassphrase?: Secret;
    certPath?: string;
    keyPath?: string;
    caPath?: string;
  };
  telemetry?: { log: boolean; correlation: boolean };
  supportLog?: { enabled: boolean; filePath: string };
  /** Job-worker transport selection (Falcon, issue #843). */
  falcon?: { transport: 'rest' | 'auto' | 'falcon'; connectTimeoutMs?: number };
  workerDefaults?: {
    jobTimeoutMs?: number;
    maxParallelJobs?: number;
    pollTimeoutMs?: number;
    workerName?: string;
    startupJitterMaxSeconds?: number;
  };
  // Raw access (canonical uppercase enums applied) keyed by env var (internal/debug).
  // Keys declared `secret: true` hold a `Secret`, never a plain string.
  __raw: Record<string, string | Secret | undefined>;
}

export interface HydratedConfiguration {
  config: CamundaConfig;
  warnings: Warning[];
  // Secret keys hold a `Secret` in `provided` and `effective`, never a plain string.
  provided: Record<string, string | Secret>; // User provided (including explicit defaults, excluding empty strings)
  effective: Record<string, string | Secret>; // All keys with effective values (defaults filled)
  redacted: Record<string, string>; // Redacted effective
  toProvidedObject(): Record<string, string | Secret>;
  toEffectiveObject(): Record<string, string | Secret>;
  toRedactedObject(): Record<string, string>;
  toDisplayString(): string;
}

export interface HydrateOptions {
  env?: Record<string, string | undefined>;
  overrides?: EnvOverrides; // strongly typed overrides
}

// Utility: deep freeze
function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const k of Object.keys(o)) {
      // @ts-ignore
      deepFreeze(o[k]);
    }
  }
  return o;
}

// Linear-time trailing-slash trim. `s.replace(/\/+$/, '')` backtracks quadratically on a
// long run of '/' that is not at the end (code scanning js/polynomial-redos, alerts #28/#29).
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--;
  return s.slice(0, end);
}

/**
 * Mask URL userinfo (`user:password@`) in any config value (#987). Applies to every key,
 * not just declared URL keys, so a new address key is covered without a schema change.
 * Works on the raw string (no URL parsing, no list splitting) and fails closed: for every
 * `@`, the run of characters before it back to the nearest `/`, `?`, `#` or
 * start of string is masked. Backslash is not a boundary: non-special schemes (e.g.
 * `postgres:`) allow a literal `\\` in userinfo, so it must stay masked. Whitespace is not a boundary: WHATWG URL parsing strips tab/CR/LF
 * and other parsers vary, so whitespace inside userinfo must stay masked. Commas are deliberately not boundaries (they are legal in
 * userinfo), and scheme shape is not required, so `//u:p@h`, `http:/u:p@h`,
 * `https:///u:p@h` and scheme-less `u:p@h` are all covered. Linear time.
 */
export function redactUrlUserinfo(v: string): string {
  if (!v.includes('@')) return v;
  let out = '';
  let segStart = 0; // start of the current unmasked run since the last boundary or '@'
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c === '@') {
      out += '***@';
      segStart = i + 1;
    } else if (c === '/' || c === '?' || c === '#') {
      out += v.slice(segStart, i + 1);
      segStart = i + 1;
    }
  }
  return out + v.slice(segStart);
}

// Secrets redaction (keep length, mask all but last 4; <=4 => all masked).
// The 4-character rule applies to the credential itself, not to any whitespace padding
// around it: keeping the last four characters of a padded short credential would show it.
function redactSecret(v: string): string {
  const core = v.trim();
  const lead = v.length - v.trimStart().length;
  const trail = v.length - v.trimEnd().length;
  const maskedCore =
    core.length <= 4 ? '*'.repeat(core.length) : '*'.repeat(core.length - 4) + core.slice(-4);
  return '*'.repeat(lead) + maskedCore + '*'.repeat(core.length === 0 ? 0 : trail);
}

function wrapSecret(v: string | undefined): Secret | undefined {
  return v ? new Secret(v) : undefined;
}

function wrapIfSecretKey(k: string, v: string): string | Secret {
  return isSecret(k as EnvVarKey) ? new Secret(v) : v;
}

function wrapSecretKeys(
  raw: Record<string, string | undefined>
): Record<string, string | Secret | undefined> {
  const out: Record<string, string | Secret | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = v !== undefined && Object.hasOwn(SCHEMA, k) ? wrapIfSecretKey(k, v) : v;
  }
  return out;
}

/**
 * Copy an override map with every value under a secret key normalised to a local, frozen
 * `Secret`, for callers (the client) that keep the overrides beyond hydration. Plain strings
 * and foreign secret holders (which may expose or later mutate their value) are both copied
 * into a fresh `Secret`; an existing local `Secret` is kept as-is.
 * @internal
 */
export function wrapSecretOverrides(overrides: EnvOverrides): EnvOverrides {
  const out: Record<string, unknown> = { ...overrides };
  for (const [k, v] of Object.entries(out)) {
    if (v instanceof Secret || !Object.hasOwn(SCHEMA, k) || !isSecret(k as EnvVarKey)) continue;
    if (typeof v === 'string') out[k] = new Secret(v);
    else if (isSecretLike(v)) out[k] = new Secret(secretInputToString(v) ?? '');
  }
  return out as EnvOverrides;
}

/** Copy an input map, turning any secret holder into its string for hydration-local use. */
function unwrapSecretInputs(input: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [k, v] of Object.entries(input)) {
    if (isSecretLike(v)) {
      out ??= { ...input };
      out[k] = secretInputToString(v);
    }
  }
  return out ?? input;
}

// Boolean parser
function parseBoolean(raw: string, key: string, errors: ConfigErrorDetail[]): boolean | undefined {
  const v = raw.trim().toLowerCase();
  if (v === '') return undefined;
  if (['true', 'yes', '1', 'on'].includes(v)) return true;
  if (['false', 'no', '0', 'off'].includes(v)) return false;
  errors.push({
    code: ConfigErrorCode.CONFIG_INVALID_BOOLEAN,
    key,
    message: `Invalid boolean value '${redactUrlUserinfo(raw)}'. Expected one of true,false,yes,no,1,0,on,off.`,
  });
  return undefined;
}

// Integer parser
function parseInteger(raw: string, key: string, errors: ConfigErrorDetail[]): number | undefined {
  const v = raw.trim();
  if (v === '') return undefined;
  if (/^[0-9]+$/.test(v)) return parseInt(v, 10);
  errors.push({
    code: ConfigErrorCode.CONFIG_INVALID_INTEGER,
    key,
    message: `Invalid integer '${redactUrlUserinfo(raw)}'. Only unsigned base-10 integers allowed.`,
  });
  return undefined;
}

// Signed integer parser (allows negative values)
function parseSignedInteger(
  raw: string,
  key: string,
  errors: ConfigErrorDetail[]
): number | undefined {
  const v = raw.trim();
  if (v === '') return undefined;
  if (/^-?[0-9]+$/.test(v)) return parseInt(v, 10);
  errors.push({
    code: ConfigErrorCode.CONFIG_INVALID_INTEGER,
    key,
    message: `Invalid integer '${redactUrlUserinfo(raw)}'. Only base-10 integers (optionally negative) allowed.`,
  });
  return undefined;
}

// Validation mini-language parser (strict per design)
function parseValidation(
  raw: string,
  errors: ConfigErrorDetail[]
): { req: ValidationMode; res: ValidationMode; raw: string } {
  const val = raw.trim();
  if (val === '') return { req: 'none', res: 'none', raw: 'req:none,res:none' };
  const lower = val.toLowerCase();
  if (['none', 'warn', 'strict', 'fanatical'].includes(lower)) {
    return {
      req: lower as ValidationMode,
      res: lower as ValidationMode,
      raw: `req:${lower},res:${lower}`,
    };
  }
  const parts = val
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const seen: Record<string, boolean> = {};
  let req: ValidationMode = 'none';
  let res: ValidationMode = 'none';
  for (const part of parts) {
    const [lhs, rhs] = part.split(':').map((s) => s?.trim().toLowerCase());
    if (!lhs || !rhs) {
      errors.push({
        code: ConfigErrorCode.CONFIG_INVALID_VALIDATION_SYNTAX,
        key: 'CAMUNDA_SDK_VALIDATION',
        message: `Malformed segment '${part}'`,
      });
      continue;
    }
    if (lhs !== 'req' && lhs !== 'res') {
      errors.push({
        code: ConfigErrorCode.CONFIG_INVALID_VALIDATION_SYNTAX,
        key: 'CAMUNDA_SDK_VALIDATION',
        message: `Unknown scope '${lhs}'`,
      });
      continue;
    }
    if (!['none', 'warn', 'strict', 'fanatical'].includes(rhs)) {
      errors.push({
        code: ConfigErrorCode.CONFIG_INVALID_VALIDATION_SYNTAX,
        key: 'CAMUNDA_SDK_VALIDATION',
        message: `Unknown mode '${rhs}'`,
      });
      continue;
    }
    if (seen[lhs]) {
      errors.push({
        code: ConfigErrorCode.CONFIG_INVALID_VALIDATION_SYNTAX,
        key: 'CAMUNDA_SDK_VALIDATION',
        message: `Duplicate scope '${lhs}'`,
      });
      continue;
    }
    seen[lhs] = true;
    if (lhs === 'req') req = rhs as ValidationMode;
    else res = rhs as ValidationMode;
  }
  return { req, res, raw: `req:${req},res:${res}` };
}

export function hydrateConfig(options: HydrateOptions = {}): HydratedConfiguration {
  const rawBaseEnv =
    options.env ||
    (typeof process !== 'undefined' ? (process.env as Record<string, string | undefined>) : {});
  // Unwrap secret holders once, up front: hydration works on plain strings internally,
  // and every credential is wrapped in a `Secret` again before anything outlives it.
  const baseEnv = unwrapSecretInputs(rawBaseEnv) as Record<string, string | undefined>;
  const overrides = unwrapSecretInputs(options.overrides || {}) as Record<string, any>;
  const errors: ConfigErrorDetail[] = [];
  const warnings: Warning[] = [];
  const provided: Record<string, string> = {};
  const effective: Record<string, string> = {};
  const rawMap: Record<string, string | undefined> = {};
  // Track provided (user intent): env or override present (non-empty string for env)
  for (const k of allKeys()) {
    if ((overrides as any)[k] !== undefined) {
      provided[k] = String((overrides as any)[k]).trim();
    } else if (baseEnv[k] !== undefined && baseEnv[k]!.trim() !== '') {
      provided[k] = baseEnv[k]!.trim();
    }
  }
  // Flag: did the user explicitly set an auth strategy (via env or overrides)?
  const userSetStrategy =
    provided.CAMUNDA_AUTH_STRATEGY !== undefined && provided.CAMUNDA_AUTH_STRATEGY.trim() !== '';

  // Build typed-env schema with parser functions that accumulate errors instead of throwing early
  const parseErrors: ConfigErrorDetail[] = [];
  function boolParserFactory(key: string) {
    return (v: string) => {
      const parsed = parseBoolean(v, key, parseErrors);
      if (parsed === undefined) return undefined;
      return parsed;
    };
  }
  function intParserFactory(key: string) {
    return (v: string) => {
      const parsed = parseInteger(v, key, parseErrors);
      if (parsed === undefined) return undefined;
      return parsed;
    };
  }
  function signedIntParserFactory(key: string) {
    return (v: string) => {
      const parsed = parseSignedInteger(v, key, parseErrors);
      if (parsed === undefined) return undefined;
      return parsed;
    };
  }
  function enumParserFactory(key: string, choices: readonly string[]) {
    // Case-insensitive parsing. Canonicalize to schema-declared casing style.
    // If all choices are lowercase => return lowercase value.
    // If all choices are uppercase => return uppercase value.
    // Mixed casing (currently unused) => return the exact schema choice matched.
    const lowered = choices.map((c) => c.toLowerCase());
    const allLower = choices.every((c) => c === c.toLowerCase());
    const allUpper = choices.every((c) => c === c.toUpperCase());
    return (v: string) => {
      const raw = v.trim();
      // Blank is unset (the SCHEMA default applies), matching the boolean/int parsers.
      if (raw === '') return undefined;
      const candidateLower = raw.toLowerCase();
      const idx = lowered.indexOf(candidateLower);
      if (idx === -1) {
        parseErrors.push({
          code: ConfigErrorCode.CONFIG_INVALID_ENUM,
          key,
          message: `Invalid value '${redactUrlUserinfo(v)}' (expected one of ${choices.join('|')}).`,
        });
        return undefined;
      }
      if (allLower) return lowered[idx];
      if (allUpper) return choices[idx];
      return choices[idx];
    };
  }

  const typedEnvSchema: Record<string, any> = {};
  for (const k of allKeys()) {
    const entry = schemaEntry(k);
    const baseOpt = { optional: true };
    if (entry.type === 'string') {
      typedEnvSchema[k] =
        entry.default !== undefined
          ? { type: 'string', default: entry.default, ...baseOpt }
          : { type: 'string', ...baseOpt };
    } else if (entry.type === 'boolean') {
      const base: any = { parser: boolParserFactory(k), ...baseOpt };
      if (entry.default !== undefined) base.default = !!entry.default;
      typedEnvSchema[k] = base;
    } else if (entry.type === 'int') {
      const base: any = { parser: intParserFactory(k), ...baseOpt };
      if (entry.default !== undefined) base.default = entry.default;
      typedEnvSchema[k] = base;
    } else if (entry.type === 'signedInt') {
      const base: any = { parser: signedIntParserFactory(k), ...baseOpt };
      if (entry.default !== undefined) base.default = entry.default;
      typedEnvSchema[k] = base;
    } else if (entry.type === 'enum') {
      const base: any = { parser: enumParserFactory(k, entry.choices || []), ...baseOpt };
      if (entry.default !== undefined) base.default = entry.default;
      typedEnvSchema[k] = base;
    }
  }

  // Compose input env (process.env + overrides stringified) (defaults handled by typed-env schema)
  const envInput: Record<string, string> = {};
  for (const k of allKeys()) {
    if ((overrides as any)[k] !== undefined) envInput[k] = String((overrides as any)[k]);
    else if (baseEnv[k] !== undefined) envInput[k] = baseEnv[k]!;
  }
  // Alias handling: promote CAMUNDA_SUPPORT_LOGGER to CAMUNDA_SUPPORT_LOG_ENABLED if set
  if (
    envInput.CAMUNDA_SUPPORT_LOG_ENABLED === undefined &&
    envInput.CAMUNDA_SUPPORT_LOGGER !== undefined
  ) {
    envInput.CAMUNDA_SUPPORT_LOG_ENABLED = envInput.CAMUNDA_SUPPORT_LOGGER;
  }

  // Aliases: accept schema-declared legacy env var names as fallbacks when the
  // canonical key is unset (e.g. ZEEBE_REST_ADDRESS -> CAMUNDA_REST_ADDRESS).
  for (const k of allKeys()) {
    if (envInput[k] !== undefined) continue;
    for (const alias of aliasesMeta(k)) {
      const aliasVal = baseEnv[alias];
      if (aliasVal !== undefined && aliasVal.trim() !== '') {
        envInput[k] = aliasVal.trim();
        break;
      }
    }
  }

  // Run typed-env (will not throw for our parser-based validation; parseErrors collects issues)
  let envTyped: Record<string, any> = {};
  envTyped = createEnv(typedEnvSchema, { env: envInput });

  // Build rawMap from typed values (string representation); fill in schema defaults
  // for unset keys. An explicitly empty / whitespace-only value is treated as unset, so
  // defaulted keys always surface their schema default in rawMap (and therefore in
  // `effective` / `__raw` and post-hydration inference) rather than an empty value.
  for (const k of allKeys()) {
    const entry = schemaEntry(k);
    const rawProvided = envInput[k];
    const providedIsEmpty = rawProvided !== undefined && rawProvided.trim() === '';
    const val = envTyped[k];
    const valIsEmptyString = typeof val === 'string' && val.trim() === '';
    if (val !== undefined && val !== null && !valIsEmptyString) {
      rawMap[k] = typeof val === 'string' ? val : String(val);
    } else if (rawProvided !== undefined && !providedIsEmpty && val === undefined) {
      // A non-empty provided value failed to parse; parseErrors already collected.
      // Leave rawMap unset so conditional logic can still detect missing requiredWhen.
    } else if (entry.default !== undefined) {
      // Unset or explicitly empty: fall back to the schema default.
      rawMap[k] = String(entry.default);
    }
  }

  // Auth strategy inference (single post-hydration transform): if the user did not
  // explicitly set a strategy and OAuth URL + client id + secret are all present,
  // infer OAUTH. Consolidated here so there is exactly one place that decides the
  // strategy (previously duplicated as a pre-typed-env pass over envInput).
  if (
    !userSetStrategy &&
    rawMap.CAMUNDA_AUTH_STRATEGY === 'NONE' &&
    rawMap.CAMUNDA_OAUTH_URL?.trim() &&
    rawMap.CAMUNDA_CLIENT_ID?.trim() &&
    rawMap.CAMUNDA_CLIENT_SECRET?.trim()
  ) {
    rawMap.CAMUNDA_AUTH_STRATEGY = 'OAUTH';
  }
  // Static bearer token inference: runs after OAuth inference so existing OAuth
  // detection keeps precedence; only a bare CAMUNDA_BEARER_TOKEN selects BEARER.
  if (
    !userSetStrategy &&
    rawMap.CAMUNDA_AUTH_STRATEGY === 'NONE' &&
    rawMap.CAMUNDA_BEARER_TOKEN?.trim()
  ) {
    rawMap.CAMUNDA_AUTH_STRATEGY = 'BEARER';
  }

  // Schema-backed accessors. `rawMap` is already fully defaulted from SCHEMA above,
  // so these surface the effective value without re-declaring literals here — keeping
  // configSchema.ts the single source of truth for defaults (#145).
  const reqStr = (k: EnvVarKey): string => {
    const v = rawMap[k];
    // Treat an explicitly empty / whitespace-only value as unset so it falls back to
    // the schema default (preserves the pre-refactor `|| 'default'` semantics — e.g.
    // an empty CAMUNDA_DEFAULT_TENANT_ID must not become an empty tenant id).
    if (v !== undefined && v.trim() !== '') return v;
    const d = defaultValue(k);
    if (d !== undefined) return String(d);
    if (v !== undefined) return v;
    throw new Error(`Internal configuration error: no value or schema default for ${k}`);
  };
  const reqInt = (k: EnvVarKey): number => {
    const n = parseInt(reqStr(k), 10);
    if (Number.isNaN(n)) {
      throw new Error(`Internal configuration error: ${k} is not a valid integer`);
    }
    return n;
  };
  const reqBool = (k: EnvVarKey): boolean => {
    // Prefer the already-typed value from typed-env; only fall back to parsing the
    // canonical string if a typed boolean is not available (avoids a redundant
    // boolean -> string -> boolean round-trip).
    const typed = envTyped[k];
    if (typeof typed === 'boolean') return typed;
    return reqStr(k).trim().toLowerCase() === 'true';
  };

  // Parse primitives (int, boolean, enum normalization) replicating original semantics
  const authStrategyRaw = reqStr('CAMUNDA_AUTH_STRATEGY');
  // The enum parser already canonicalizes to the schema casing (uppercase), so no
  // re-normalization is needed here.
  const authStrategy = authStrategyRaw;
  if (!['NONE', 'OAUTH', 'BASIC', 'BEARER'].includes(authStrategy)) {
    errors.push({
      code: ConfigErrorCode.CONFIG_INVALID_ENUM,
      key: 'CAMUNDA_AUTH_STRATEGY',
      message: `Invalid auth strategy '${redactUrlUserinfo(authStrategyRaw)}'. Expected NONE|OAUTH|BASIC|BEARER.`,
    });
  }

  // Collect conditional missing keys by strategy for merged error messages
  const missingByCondition: Record<string, string[]> = {};

  // Conditional requirement evaluation
  for (const k of allKeys()) {
    const req = requiredWhenMeta(k as EnvVarKey);
    if (req) {
      const condValue = rawMap[req.key]?.trim().toUpperCase();
      if (condValue === req.equals) {
        const origin = (baseEnv[k] ?? overrides[k] ?? '').toString().trim();
        if (origin === '') {
          const list = missingByCondition[req.equals] || (missingByCondition[req.equals] = []);
          list.push(k);
        }
      }
    }
  }

  // Merge parseErrors into main errors (after conditional pass to accumulate all)
  for (const pe of parseErrors) errors.push(pe);
  // Filter: eliminate any error without a key (we only care about keyed invalid values)
  for (let i = errors.length - 1; i >= 0; i--) {
    if (!errors[i].key) errors.splice(i, 1);
  }
  // Remove any spurious errors recorded without key (guard future logic)
  // Also, do not treat missing optional keys as errors: current parseErrors only include invalid provided values.

  // Aggregate missing condition keys into single error per condition (strategy)
  for (const cond of Object.keys(missingByCondition)) {
    const keys = Array.from(new Set(missingByCondition[cond])).sort();
    errors.push({
      code: ConfigErrorCode.CONFIG_MISSING_REQUIRED,
      message: `Missing required configuration for ${cond}: ${keys.join(', ')}`,
      details: { strategy: cond, keys },
    });
  }

  // TLS / mTLS validation.
  // CA-only is valid (trust a self-signed server cert without client identity).
  // Client cert and key must come as a pair.
  // A passphrase without a client key is invalid.
  const mtlsCertProvided = !!(rawMap.CAMUNDA_MTLS_CERT || rawMap.CAMUNDA_MTLS_CERT_PATH);
  const mtlsKeyProvided = !!(rawMap.CAMUNDA_MTLS_KEY || rawMap.CAMUNDA_MTLS_KEY_PATH);
  if (mtlsCertProvided !== mtlsKeyProvided) {
    errors.push({
      code: ConfigErrorCode.CONFIG_MISSING_REQUIRED,
      message:
        'Incomplete mTLS configuration; both certificate (CAMUNDA_MTLS_CERT|_PATH) and key (CAMUNDA_MTLS_KEY|_PATH) must be provided together.',
    });
  }
  if (rawMap.CAMUNDA_MTLS_KEY_PASSPHRASE && !mtlsKeyProvided) {
    errors.push({
      code: ConfigErrorCode.CONFIG_MISSING_REQUIRED,
      message: 'CAMUNDA_MTLS_KEY_PASSPHRASE is set but no client key was provided.',
    });
  }

  // The application user agent is placed into a `User-Agent` header value at request
  // time (issue #693). Values outside the HTTP field-value grammar (controls such as
  // CR/LF/NUL, or non-Latin-1 bytes like 🚀) make `Headers.set()` throw deep inside the
  // first REST or OAuth request — fail fast here with an actionable error instead.
  // Matches the fetch spec's field-value definition: any number of HTAB/SP/VCHAR or
  // obs-text (0x80–0xFF) bytes.
  const userAgentRaw = rawMap.CAMUNDA_USER_AGENT?.trim();
  if (userAgentRaw && !/^[\t\x20-\x7E\x80-\xFF]*$/.test(userAgentRaw)) {
    errors.push({
      code: ConfigErrorCode.CONFIG_INVALID_VALUE,
      key: 'CAMUNDA_USER_AGENT',
      message:
        'CAMUNDA_USER_AGENT is not a valid HTTP header value: it must contain only printable Latin-1 characters (no control characters such as CR/LF, and no characters above U+00FF).',
    });
  }

  // Parse validation config after potential errors so we gather full set
  const validationRaw = reqStr('CAMUNDA_SDK_VALIDATION');
  const validation = parseValidation(validationRaw, errors);

  // If any errors, throw aggregated (sorted by key then code for determinism)
  if (errors.length) {
    errors.sort((a, b) => (a.key || '').localeCompare(b.key || '') || a.code.localeCompare(b.code));
    throw new CamundaConfigurationError(errors);
  }

  // Build effective map (string values) & redacted
  for (const k of allKeys()) {
    const val = rawMap[k];
    if (val !== undefined) effective[k] = val;
  }
  // Redacted copy
  const redacted: Record<string, string> = {};
  for (const [k, v] of Object.entries(effective)) {
    if (isSecret(k as EnvVarKey) && v) redacted[k] = redactSecret(v);
    else redacted[k] = typeof v === 'string' ? redactUrlUserinfo(v) : v;
  }

  // Normalize restAddress to ensure it ends with /v2 (idempotent), unless the user
  // opted out via CAMUNDA_REST_ADDRESS_EXACT — then use the address exactly as given
  // (for gateway/reverse-proxy deployments whose base path does not follow /v2).
  const _restAddressExact = reqBool('CAMUNDA_REST_ADDRESS_EXACT');
  let _restAddress = reqStr('CAMUNDA_REST_ADDRESS');
  if (_restAddress) {
    // Trim whitespace and trailing slashes first
    _restAddress = _restAddress.trim();
    if (_restAddressExact) {
      // Exact mode: do not append /v2, but still strip trailing slashes so the
      // join with an operation path (which begins with '/') does not produce a
      // double-slash request path (e.g. `.../api/` + `/license` -> `.../api//license`).
      _restAddress = trimTrailingSlashes(_restAddress);
    } else if (!/\/v2\/?$/i.test(_restAddress)) {
      // If it already ends with /v2 or /v2/, leave as-is; else append
      _restAddress = `${trimTrailingSlashes(_restAddress)}/v2`;
    } else {
      // Canonicalize to no trailing slash (optional design choice); keep existing behavior by not altering
    }
  }
  // Apply backpressure profile defaults if individual vars not explicitly provided.
  // The enum parser already canonicalizes to schema casing (uppercase).
  const profile = reqStr('CAMUNDA_SDK_BACKPRESSURE_PROFILE');
  interface BpPreset {
    initialMax: number;
    soft: number;
    severe: number;
    recoveryInterval: number;
    recoveryStep: number;
    quietMs: number;
    floor: number;
    severeThreshold: number;
    maxWaiters: number;
    healthyRecoveryMultiplier: number;
    unlimitedAfterHealthyMs: number;
  }
  // BALANCED (and observe-only LEGACY) are exactly the SCHEMA defaults, derived here
  // so the values are declared once in configSchema.ts (#145). CONSERVATIVE and
  // AGGRESSIVE are intentional deltas and remain explicit. reqInt() fails fast if a
  // backpressure key ever loses its schema default (rather than silently yielding NaN).
  const schemaBpDefaults: BpPreset = {
    initialMax: reqInt('CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX'),
    soft: reqInt('CAMUNDA_SDK_BACKPRESSURE_SOFT_FACTOR'),
    severe: reqInt('CAMUNDA_SDK_BACKPRESSURE_SEVERE_FACTOR'),
    recoveryInterval: reqInt('CAMUNDA_SDK_BACKPRESSURE_RECOVERY_INTERVAL_MS'),
    recoveryStep: reqInt('CAMUNDA_SDK_BACKPRESSURE_RECOVERY_STEP'),
    quietMs: reqInt('CAMUNDA_SDK_BACKPRESSURE_DECAY_QUIET_MS'),
    floor: reqInt('CAMUNDA_SDK_BACKPRESSURE_FLOOR'),
    severeThreshold: reqInt('CAMUNDA_SDK_BACKPRESSURE_SEVERE_THRESHOLD'),
    maxWaiters: reqInt('CAMUNDA_SDK_BACKPRESSURE_MAX_WAITERS'),
    healthyRecoveryMultiplier: reqInt('CAMUNDA_SDK_BACKPRESSURE_HEALTHY_RECOVERY_MULTIPLIER'),
    unlimitedAfterHealthyMs: reqInt('CAMUNDA_SDK_BACKPRESSURE_UNLIMITED_AFTER_HEALTHY_MS'),
  };
  const PRESETS: Record<string, BpPreset> = {
    BALANCED: schemaBpDefaults,
    CONSERVATIVE: {
      initialMax: 12,
      soft: 60,
      severe: 40,
      recoveryInterval: 1200,
      recoveryStep: 1,
      quietMs: 2500,
      floor: 1,
      severeThreshold: 2,
      maxWaiters: 500,
      healthyRecoveryMultiplier: 130,
      unlimitedAfterHealthyMs: 60_000,
    },
    AGGRESSIVE: {
      initialMax: 24,
      soft: 80,
      severe: 60,
      recoveryInterval: 800,
      recoveryStep: 2,
      quietMs: 1500,
      floor: 2,
      severeThreshold: 4,
      maxWaiters: 2000,
      healthyRecoveryMultiplier: 200,
      unlimitedAfterHealthyMs: 15_000,
    },
    // observe-only: still needs plausible defaults if the user overrides individual knobs
    LEGACY: schemaBpDefaults,
  };
  const preset = PRESETS[profile] || PRESETS.BALANCED;
  // Only override when user did NOT explicitly provide a value (env or override). We rely on the
  // 'provided' map built earlier; default schema values should not block profile application.
  function ensure(k: string, val: number) {
    if (!provided[k]) rawMap[k] = String(val);
  }
  // Only fill when the specific env var is absent (explicit override wins over profile).
  ensure('CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX', preset.initialMax);
  ensure('CAMUNDA_SDK_BACKPRESSURE_SOFT_FACTOR', preset.soft);
  ensure('CAMUNDA_SDK_BACKPRESSURE_SEVERE_FACTOR', preset.severe);
  ensure('CAMUNDA_SDK_BACKPRESSURE_RECOVERY_INTERVAL_MS', preset.recoveryInterval);
  ensure('CAMUNDA_SDK_BACKPRESSURE_RECOVERY_STEP', preset.recoveryStep);
  ensure('CAMUNDA_SDK_BACKPRESSURE_DECAY_QUIET_MS', preset.quietMs);
  ensure('CAMUNDA_SDK_BACKPRESSURE_FLOOR', preset.floor);
  ensure('CAMUNDA_SDK_BACKPRESSURE_SEVERE_THRESHOLD', preset.severeThreshold);
  ensure('CAMUNDA_SDK_BACKPRESSURE_MAX_WAITERS', preset.maxWaiters);
  ensure('CAMUNDA_SDK_BACKPRESSURE_HEALTHY_RECOVERY_MULTIPLIER', preset.healthyRecoveryMultiplier);
  ensure('CAMUNDA_SDK_BACKPRESSURE_UNLIMITED_AFTER_HEALTHY_MS', preset.unlimitedAfterHealthyMs);
  const config: CamundaConfig = {
    restAddress: _restAddress,
    restAddressExact: _restAddressExact,
    tokenAudience: reqStr('CAMUNDA_TOKEN_AUDIENCE'),
    defaultTenantId: reqStr('CAMUNDA_DEFAULT_TENANT_ID'),
    // Raw comma-split entries; workers trim them and drop blanks (kept out of the core bundle).
    tenantIds: rawMap.CAMUNDA_TENANT_IDS?.split(',') ?? [],
    httpRetry: {
      maxAttempts: reqInt('CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS'),
      baseDelayMs: reqInt('CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS'),
      maxDelayMs: reqInt('CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS'),
    },
    httpPool: {
      keepAliveTimeoutMs: reqInt('CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS'),
      maxConnections: reqInt('CAMUNDA_SDK_HTTP_MAX_CONNECTIONS'),
      overflow: reqStr('CAMUNDA_SDK_HTTP_POOL_OVERFLOW') === 'FAIL_FAST' ? 'FAIL_FAST' : 'BLOCK',
      maxWaitMs: reqInt('CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS'),
    },
    initiationRetryBackpressure: reqBool('CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE'),
    initiationLimiter: {
      maxInFlight: lenientNonNegInt(rawMap.CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT),
      overflow:
        rawMap.CAMUNDA_SDK_INITIATION_OVERFLOW?.trim().toUpperCase() === 'BLOCK'
          ? 'block'
          : 'failFast',
      maxWaitMs: lenientNonNegInt(rawMap.CAMUNDA_SDK_INITIATION_MAX_WAIT_MS),
    },
    retryUnknownOutcome: reqBool('CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME'),
    jobCommandRetry: {
      unfencedFailAndError:
        reqStr('CAMUNDA_JOB_COMMAND_RETRY_UNFENCED') === 'within-lease' ? 'within-lease' : 'off',
      leaseMarginMs: reqInt('CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS'),
    },
    backpressure: {
      enabled: profile !== 'LEGACY',
      profile,
      observeOnly: profile === 'LEGACY',
      initialMax: reqInt('CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX'),
      softFactor: Math.min(1, Math.max(0.01, reqInt('CAMUNDA_SDK_BACKPRESSURE_SOFT_FACTOR') / 100)),
      severeFactor: Math.min(
        1,
        Math.max(0.01, reqInt('CAMUNDA_SDK_BACKPRESSURE_SEVERE_FACTOR') / 100)
      ),
      recoveryIntervalMs: reqInt('CAMUNDA_SDK_BACKPRESSURE_RECOVERY_INTERVAL_MS'),
      recoveryStep: reqInt('CAMUNDA_SDK_BACKPRESSURE_RECOVERY_STEP'),
      decayQuietMs: reqInt('CAMUNDA_SDK_BACKPRESSURE_DECAY_QUIET_MS'),
      floor: reqInt('CAMUNDA_SDK_BACKPRESSURE_FLOOR'),
      severeThreshold: reqInt('CAMUNDA_SDK_BACKPRESSURE_SEVERE_THRESHOLD'),
      maxWaiters: reqInt('CAMUNDA_SDK_BACKPRESSURE_MAX_WAITERS'),
      healthyRecoveryMultiplier: Math.max(
        1,
        reqInt('CAMUNDA_SDK_BACKPRESSURE_HEALTHY_RECOVERY_MULTIPLIER') / 100
      ),
      unlimitedAfterHealthyMs: reqInt('CAMUNDA_SDK_BACKPRESSURE_UNLIMITED_AFTER_HEALTHY_MS'),
    },
    oauth: {
      clientId: rawMap.CAMUNDA_CLIENT_ID?.trim() || undefined,
      clientSecret: wrapSecret(rawMap.CAMUNDA_CLIENT_SECRET?.trim()),
      oauthUrl: reqStr('CAMUNDA_OAUTH_URL'),
      grantType: reqStr('CAMUNDA_OAUTH_GRANT_TYPE'),
      scope: rawMap.CAMUNDA_OAUTH_SCOPE?.trim() || undefined,
      timeoutMs: reqInt('CAMUNDA_OAUTH_TIMEOUT_MS'),
      retry: {
        max: reqInt('CAMUNDA_OAUTH_RETRY_MAX'),
        baseDelayMs: reqInt('CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS'),
      },
      cacheDir: rawMap.CAMUNDA_OAUTH_CACHE_DIR?.trim() || undefined,
    },
    auth: {
      strategy: authStrategy as AuthStrategy,
      // Credentials are carried whenever configured, independent of the active strategy, so
      // configuredSecretsForRedaction() can still scrub them from logs and HTTP errors when
      // another strategy (OAuth inference, explicit NONE) wins. Header selection keys on
      // `strategy`, never on the presence of these objects.
      basic:
        authStrategy === 'BASIC' ||
        rawMap.CAMUNDA_BASIC_AUTH_USERNAME?.trim() ||
        rawMap.CAMUNDA_BASIC_AUTH_PASSWORD?.trim()
          ? {
              username: rawMap.CAMUNDA_BASIC_AUTH_USERNAME?.trim(),
              password: wrapSecret(rawMap.CAMUNDA_BASIC_AUTH_PASSWORD?.trim()),
            }
          : undefined,
      bearer:
        authStrategy === 'BEARER' || rawMap.CAMUNDA_BEARER_TOKEN?.trim()
          ? { token: wrapSecret(rawMap.CAMUNDA_BEARER_TOKEN?.trim()) }
          : undefined,
    },
    validation: { req: validation.req, res: validation.res, raw: validation.raw },
    logLevel: reqStr('CAMUNDA_SDK_LOG_LEVEL') as CamundaConfig['logLevel'],
    userAgent: rawMap.CAMUNDA_USER_AGENT?.trim() || undefined,
    eventual: {
      pollDefaultMs: reqInt('CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS'),
    },
    mtls:
      rawMap.CAMUNDA_MTLS_CERT_PATH ||
      rawMap.CAMUNDA_MTLS_KEY_PATH ||
      rawMap.CAMUNDA_MTLS_CA_PATH ||
      rawMap.CAMUNDA_MTLS_CERT ||
      rawMap.CAMUNDA_MTLS_KEY ||
      rawMap.CAMUNDA_MTLS_CA ||
      rawMap.CAMUNDA_MTLS_KEY_PASSPHRASE
        ? {
            cert: rawMap.CAMUNDA_MTLS_CERT || undefined,
            key: wrapSecret(rawMap.CAMUNDA_MTLS_KEY),
            ca: rawMap.CAMUNDA_MTLS_CA || undefined,
            keyPassphrase: wrapSecret(rawMap.CAMUNDA_MTLS_KEY_PASSPHRASE),
            certPath: rawMap.CAMUNDA_MTLS_CERT_PATH || undefined,
            keyPath: rawMap.CAMUNDA_MTLS_KEY_PATH || undefined,
            caPath: rawMap.CAMUNDA_MTLS_CA_PATH || undefined,
          }
        : undefined,
    telemetry: {
      log: reqBool('CAMUNDA_SDK_TELEMETRY_LOG'),
      correlation: reqBool('CAMUNDA_SDK_TELEMETRY_CORRELATION'),
    },
    supportLog: {
      enabled: reqBool('CAMUNDA_SUPPORT_LOG_ENABLED'),
      filePath:
        rawMap.CAMUNDA_SUPPORT_LOG_FILE_PATH ||
        (node && typeof process !== 'undefined' && typeof process.cwd === 'function'
          ? node.path.join(process.cwd(), 'camunda-support.log')
          : 'camunda-support.log'),
    },
    falcon: {
      transport: reqStr('CAMUNDA_WORKER_TRANSPORT') as 'rest' | 'auto' | 'falcon',
      connectTimeoutMs: reqInt('CAMUNDA_FALCON_CONNECT_TIMEOUT_MS'),
    },
    workerDefaults:
      rawMap.CAMUNDA_WORKER_TIMEOUT ||
      rawMap.CAMUNDA_WORKER_MAX_CONCURRENT_JOBS ||
      rawMap.CAMUNDA_WORKER_REQUEST_TIMEOUT ||
      rawMap.CAMUNDA_WORKER_NAME ||
      rawMap.CAMUNDA_WORKER_STARTUP_JITTER_MAX_SECONDS
        ? {
            jobTimeoutMs: rawMap.CAMUNDA_WORKER_TIMEOUT
              ? parseInt(rawMap.CAMUNDA_WORKER_TIMEOUT, 10)
              : undefined,
            maxParallelJobs: rawMap.CAMUNDA_WORKER_MAX_CONCURRENT_JOBS
              ? parseInt(rawMap.CAMUNDA_WORKER_MAX_CONCURRENT_JOBS, 10)
              : undefined,
            pollTimeoutMs: rawMap.CAMUNDA_WORKER_REQUEST_TIMEOUT
              ? parseInt(rawMap.CAMUNDA_WORKER_REQUEST_TIMEOUT, 10)
              : undefined,
            workerName: rawMap.CAMUNDA_WORKER_NAME || undefined,
            startupJitterMaxSeconds: rawMap.CAMUNDA_WORKER_STARTUP_JITTER_MAX_SECONDS
              ? parseInt(rawMap.CAMUNDA_WORKER_STARTUP_JITTER_MAX_SECONDS, 10)
              : undefined,
          }
        : undefined,
    __raw: wrapSecretKeys(rawMap),
  };

  deepFreeze(config);

  const api: HydratedConfiguration = {
    config,
    warnings,
    provided: Object.keys(provided)
      .sort()
      .reduce<Record<string, string | Secret>>((acc, k) => {
        acc[k] = wrapIfSecretKey(k, provided[k]);
        return acc;
      }, {}),
    effective: Object.keys(effective)
      .sort()
      .reduce<Record<string, string | Secret>>((acc, k) => {
        acc[k] = wrapIfSecretKey(k, effective[k]);
        return acc;
      }, {}),
    redacted: Object.keys(redacted)
      .sort()
      .reduce<Record<string, string>>((acc, k) => {
        acc[k] = redacted[k];
        return acc;
      }, {}),
    toProvidedObject() {
      return { ...this.provided };
    },
    toEffectiveObject() {
      return { ...this.effective };
    },
    toRedactedObject() {
      return { ...this.redacted };
    },
    toDisplayString() {
      return Object.entries(this.redacted)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');
    },
  };
  // Record last hydrated configuration for runtime consumers (e.g., validation gating) that
  // call convenience helpers without explicit DI. This preserves test semantics where
  // hydrateConfig({ env: { ... } }) is invoked directly without also calling a higher-level
  // apply function. (Greenfield simplification: single source of truth here.)
  try {
    (globalThis as any).__CAMUNDA_SDK_LAST_CONFIG = api;
  } catch {
    /* ignore (SSR edge) */
  }
  return api;
}

// Async variant scaffolding (supports fetch + timeout + window global). Implementation minimal until browser integration.
export interface HydrateAsyncOptions extends HydrateOptions {
  fetch?: () => Promise<Record<string, string | undefined>>;
  timeoutMs?: number;
}
export async function hydrateConfigAsync(
  options: HydrateAsyncOptions = {}
): Promise<HydratedConfiguration> {
  const { fetch, timeoutMs } = options;
  let fetched: Record<string, string | undefined> = {};
  if (fetch) {
    fetched = await (timeoutMs ? withTimeout(fetch(), timeoutMs) : fetch());
  } else if (typeof window !== 'undefined' && (window as any).CAMUNDA_CONFIG) {
    fetched = (window as any).CAMUNDA_CONFIG;
  }
  return hydrateConfig({
    env: { ...(options.env || {}), ...fetched },
    overrides: options.overrides,
  });
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  // A liveness bound: real time even under a pinned clock, but routed through the one
  // module allowed to own timers so the budget is released however the race settles.
  const budget = liveClock.deadline(ms);
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, rej) => {
        const fail = () =>
          rej(
            new CamundaConfigurationError([
              {
                code: ConfigErrorCode.CONFIG_INVALID_ENUM,
                message: `Configuration fetch timed out after ${ms}ms`,
              },
            ])
          );
        if (budget.signal.aborted) fail();
        else budget.signal.addEventListener('abort', fail, { once: true });
      }),
    ]);
  } finally {
    // Covers all three outcomes: fetch resolved, fetch rejected, or the deadline won.
    // `dispose` is `clearTimeout`, so calling it after the timer fired is a no-op.
    budget.dispose();
  }
}

// Export spec for TypeDoc extraction tooling
// Export projection of schema entries for docs generation
export function configurationSpec() {
  return SCHEMA;
}

/**
 * Non-mutating accessor for the most recently hydrated configuration.
 * Returns the same HydratedConfiguration object that the last call to
 * hydrateConfig / hydrateConfigAsync produced, or undefined if hydration
 * has not occurred yet in this process. This function NEVER performs
 * hydration itself (no environment reads / parsing side-effects).
 */
export function getConfig(): HydratedConfiguration | undefined {
  try {
    return (globalThis as any).__CAMUNDA_SDK_LAST_CONFIG as HydratedConfiguration | undefined;
  } catch {
    return undefined;
  }
}

/** Parse a non-negative integer; anything else (blank, non-numeric, negative) is 0. */
function lenientNonNegInt(v: string | undefined): number {
  if (v === undefined || !/^\s*\d+\s*$/.test(v)) return 0;
  const n = Number.parseInt(v, 10);
  return Number.isSafeInteger(n) ? n : 0;
}
