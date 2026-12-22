import type { SecretLike } from './secret';
// Canonical configuration schema (single source of truth)
// Each entry describes one environment variable exposed to users.
// Types are inferred via 'as const' and mapped to runtime & compile-time types.

export const SCHEMA = {
  CAMUNDA_REST_ADDRESS: {
    type: 'string',
    default: 'http://localhost:8080/v2',
    aliases: ['ZEEBE_REST_ADDRESS'],
    doc: 'Base REST endpoint address. Legacy alias: ZEEBE_REST_ADDRESS (used only when CAMUNDA_REST_ADDRESS is unset).',
  },
  CAMUNDA_REST_ADDRESS_EXACT: {
    type: 'boolean',
    default: false,
    doc: 'Disable the automatic /v2 suffix so CAMUNDA_REST_ADDRESS is used as the base path. The value is still normalized (surrounding whitespace and trailing slashes are trimmed) — this option only suppresses the /v2 append, it does not preserve the address byte-for-byte. Useful for gateway/reverse-proxy deployments whose base path does not follow the /v2 convention.',
  },
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: {
    desc: 'Maximum total HTTP attempts (including the initial attempt) for transient failures (429,503, network).',
    type: 'int',
    default: 3,
  },
  CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: {
    desc: 'Base delay in milliseconds for exponential backoff (full jitter) for HTTP retries.',
    type: 'int',
    default: 100,
  },
  CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: {
    desc: 'Maximum delay cap in milliseconds for HTTP retry backoff.',
    type: 'int',
    default: 2000,
  },
  CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: {
    desc: "Node only: idle keep-alive timeout in milliseconds for pooled HTTP connections of the client's shared undici Agent (matches the Java client default).",
    type: 'int',
    default: 45000,
  },
  CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: {
    desc: "Node only: maximum number of HTTP connections per origin in the client's shared undici Agent. Shared by every worker and by token fetches of the client. It is also the cap on REST calls in flight: the SDK admits at most this many at once, so no call waits in the HTTP library's own queue (see CAMUNDA_SDK_HTTP_POOL_OVERFLOW). 0 or a negative value removes the limit.",
    type: 'signedInt',
    default: 100,
  },
  CAMUNDA_SDK_HTTP_POOL_OVERFLOW: {
    type: 'enum',
    choices: ['BLOCK', 'FAIL_FAST'] as const,
    default: 'BLOCK',
    doc: 'Node only: what a REST call does when CAMUNDA_SDK_HTTP_MAX_CONNECTIONS calls are already in flight on the client. BLOCK (default): wait in the SDK for a free connection, up to CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS, then fail. FAIL_FAST: fail at once. The call is never queued inside the HTTP library.',
  },
  CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS: {
    type: 'int',
    default: 600000,
    doc: 'Node only: with CAMUNDA_SDK_HTTP_POOL_OVERFLOW=BLOCK, how long (ms) a REST call waits for a free connection before it fails. 0 fails at once, like FAIL_FAST. Capped at 600000.',
  },
  CAMUNDA_TOKEN_AUDIENCE: {
    type: 'string',
    default: 'zeebe.camunda.io',
    doc: 'Token audience for OAuth flows.',
  },
  CAMUNDA_CLIENT_ID: {
    type: 'string',
    doc: 'OAuth client id (required when CAMUNDA_AUTH_STRATEGY=OAUTH).',
    requiredWhen: { key: 'CAMUNDA_AUTH_STRATEGY', equals: 'OAUTH' },
  },
  CAMUNDA_CLIENT_SECRET: {
    type: 'string',
    secret: true,
    doc: 'OAuth client secret (required when CAMUNDA_AUTH_STRATEGY=OAUTH).',
    requiredWhen: { key: 'CAMUNDA_AUTH_STRATEGY', equals: 'OAUTH' },
  },
  CAMUNDA_OAUTH_URL: {
    type: 'string',
    default: 'https://login.cloud.camunda.io/oauth/token',
    doc: 'OAuth token URL.',
  },
  CAMUNDA_OAUTH_GRANT_TYPE: {
    type: 'string',
    default: 'client_credentials',
    doc: 'OAuth grant type.',
  },
  CAMUNDA_OAUTH_SCOPE: {
    type: 'string',
    doc: 'Optional OAuth scope (space-separated).',
  },
  CAMUNDA_OAUTH_TIMEOUT_MS: {
    type: 'int',
    default: 5000,
    doc: 'Timeout in ms for OAuth token fetch.',
  },
  CAMUNDA_OAUTH_RETRY_MAX: {
    type: 'int',
    default: 5,
    doc: 'Maximum OAuth token fetch attempts (including initial).',
  },
  CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: {
    type: 'int',
    default: 1000,
    doc: 'Base delay (ms) for first retry (exponential backoff).',
  },
  CAMUNDA_OAUTH_CACHE_DIR: {
    type: 'string',
    doc: 'Directory for disk caching OAuth tokens (Node only).',
  },
  CAMUNDA_AUTH_STRATEGY: {
    type: 'enum',
    choices: ['NONE', 'OAUTH', 'BASIC', 'BEARER'] as const,
    default: 'NONE',
    doc: 'Authentication strategy.',
  },
  CAMUNDA_BASIC_AUTH_USERNAME: {
    type: 'string',
    doc: 'Basic auth username (required when CAMUNDA_AUTH_STRATEGY=BASIC).',
    requiredWhen: { key: 'CAMUNDA_AUTH_STRATEGY', equals: 'BASIC' },
  },
  CAMUNDA_BASIC_AUTH_PASSWORD: {
    type: 'string',
    secret: true,
    doc: 'Basic auth password (required when CAMUNDA_AUTH_STRATEGY=BASIC).',
    requiredWhen: { key: 'CAMUNDA_AUTH_STRATEGY', equals: 'BASIC' },
  },
  CAMUNDA_BEARER_TOKEN: {
    type: 'string',
    secret: true,
    doc: 'Static bearer token sent as `Authorization: Bearer <token>` on every request (required when CAMUNDA_AUTH_STRATEGY=BEARER; selects BEARER automatically when CAMUNDA_AUTH_STRATEGY is unset and no OAuth credentials are configured). Not refreshed.',
    requiredWhen: { key: 'CAMUNDA_AUTH_STRATEGY', equals: 'BEARER' },
  },
  CAMUNDA_USER_AGENT: {
    type: 'string',
    doc: 'Application user agent appended after the SDK identifier (camunda-orchestration-sdk-js/<version>) in the User-Agent header. Never replaces the SDK identifier.',
  },
  CAMUNDA_SDK_VALIDATION: {
    type: 'string',
    default: 'req:none,res:none',
    doc: 'Validation mini-language controlling req/res modes.',
  },
  CAMUNDA_SDK_LOG_LEVEL: {
    type: 'enum',
    choices: ['silent', 'error', 'warn', 'info', 'debug', 'trace', 'silly'] as const,
    default: 'info',
    doc: 'SDK log level. "silly" adds unsafe deep diagnostics including HTTP request and response bodies.',
  },
  CAMUNDA_SDK_TELEMETRY_LOG: {
    type: 'boolean',
    default: false,
    doc: 'Emit telemetry (auth/http/retry) events to the SDK logger automatically (no code).',
  },
  CAMUNDA_SDK_TELEMETRY_CORRELATION: {
    type: 'boolean',
    default: false,
    doc: 'Enable correlation context (withCorrelation helper) when auto telemetry logging is on.',
  },
  CAMUNDA_MTLS_CERT_PATH: { type: 'string', doc: 'Path to client certificate (PEM) for mTLS.' },
  CAMUNDA_MTLS_KEY_PATH: { type: 'string', doc: 'Path to client private key (PEM) for mTLS.' },
  CAMUNDA_MTLS_CA_PATH: { type: 'string', doc: 'Path to CA certificate bundle (PEM) for mTLS.' },
  CAMUNDA_MTLS_KEY_PASSPHRASE: {
    type: 'string',
    secret: true,
    doc: 'Optional passphrase for encrypted private key.',
  },
  CAMUNDA_MTLS_CERT: { type: 'string', doc: 'Inline PEM client certificate.' },
  CAMUNDA_MTLS_KEY: { type: 'string', secret: true, doc: 'Inline PEM client private key.' },
  CAMUNDA_MTLS_CA: { type: 'string', doc: 'Inline PEM CA bundle.' },
  CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS: {
    type: 'int',
    default: 500,
    doc: 'Default poll interval (ms) for eventually consistent endpoint polling.',
  },
  CAMUNDA_DEFAULT_TENANT_ID: {
    type: 'string',
    default: '<default>',
    doc: 'Default tenant id applied to operations when an explicit tenantId is not provided (branded TenantId).',
  },
  CAMUNDA_TENANT_IDS: {
    type: 'string',
    doc: 'Comma-separated job worker tenant ids.',
  },
  // CAMUNDA_SDK_BACKPRESSURE_ENABLED removed in favor of profile LEGACY (observe-only) vs others (active gating)
  CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX: {
    type: 'int',
    default: 16,
    doc: 'Initial concurrency cap. 16 (default) pre-caps at t=0. 0 means unlimited until the first 429/503, then bootstrap 16 and soft-scale.',
  },
  CAMUNDA_SDK_BACKPRESSURE_SOFT_FACTOR: {
    type: 'int',
    default: 70,
    doc: 'Percentage (integer) multiplier applied to permits on soft backpressure event (e.g. 70 => 0.7x).',
  },
  CAMUNDA_SDK_BACKPRESSURE_SEVERE_FACTOR: {
    type: 'int',
    default: 50,
    doc: 'Percentage multiplier applied when escalating to severe (e.g. 50 => 0.5x).',
  },
  CAMUNDA_SDK_BACKPRESSURE_RECOVERY_INTERVAL_MS: {
    type: 'int',
    default: 1000,
    doc: 'Interval in ms between passive recovery checks while healthy hints observed.',
  },
  CAMUNDA_SDK_BACKPRESSURE_RECOVERY_STEP: {
    type: 'int',
    default: 1,
    doc: 'Permits regained per recovery interval until reaching bootstrap cap.',
  },
  CAMUNDA_SDK_BACKPRESSURE_DECAY_QUIET_MS: {
    type: 'int',
    default: 2000,
    doc: 'Quiet period (ms) without backpressure signals required to downgrade severity.',
  },
  CAMUNDA_SDK_BACKPRESSURE_FLOOR: {
    type: 'int',
    default: 1,
    doc: 'Minimum floor concurrency when degraded.',
  },
  CAMUNDA_SDK_BACKPRESSURE_SEVERE_THRESHOLD: {
    type: 'int',
    default: 3,
    doc: 'Consecutive backpressure events required to enter severe state.',
  },
  CAMUNDA_SDK_BACKPRESSURE_MAX_WAITERS: {
    type: 'int',
    default: 1000,
    doc: 'Maximum number of queued waiters before fail-fast rejection to prevent unbounded memory growth.',
  },
  CAMUNDA_SDK_BACKPRESSURE_HEALTHY_RECOVERY_MULTIPLIER: {
    type: 'int',
    default: 150,
    doc: 'Percentage (integer) multiplicative growth factor for permits during healthy recovery (e.g. 150 => 1.5x). Applied each recovery interval once severity is healthy.',
  },
  CAMUNDA_SDK_BACKPRESSURE_UNLIMITED_AFTER_HEALTHY_MS: {
    type: 'int',
    default: 30000,
    doc: 'Sustained healthy period (ms) after which permits return to unlimited (no cap).',
  },
  CAMUNDA_SDK_BACKPRESSURE_PROFILE: {
    type: 'enum',
    choices: ['BALANCED', 'CONSERVATIVE', 'AGGRESSIVE', 'LEGACY'] as const,
    default: 'BALANCED',
    doc: 'Preset profile for backpressure tuning (LEGACY = observe-only, no gating; other profiles enable adaptive global concurrency control).',
  },
  // Support logging (optional diagnostic file emission; Node-only)
  CAMUNDA_SUPPORT_LOG_ENABLED: {
    type: 'boolean',
    default: false,
    doc: 'Enable creation of a support log file with environment & configuration diagnostics (Node-only).',
  },
  CAMUNDA_SUPPORT_LOG_FILE_PATH: {
    type: 'string',
    doc: 'Override support log output file path (default: ./camunda-support.log in current working directory).',
  },
  // Backward-compatible alias (boolean) if users set CAMUNDA_SUPPORT_LOGGER=true by mistake
  CAMUNDA_SUPPORT_LOGGER: {
    type: 'boolean',
    default: false,
    doc: 'Alias for CAMUNDA_SUPPORT_LOG_ENABLED (deprecated).',
  },
  CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: {
    type: 'boolean',
    default: false,
    doc: 'Retry initiating calls (createProcessInstance, createDeployment, publishMessage, broadcastSignal) on HTTP 429/503 using the CAMUNDA_SDK_HTTP_RETRY_* backoff and budget. Default false: they are sent once and raise a BackpressureSdkError. The retryInitiationBackpressure client option overrides this.',
  },
  CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT: {
    type: 'string',
    default: '0',
    doc: 'Maximum concurrent initiating calls (createProcessInstance, createDeployment, publishMessage, broadcastSignal). 0 (default) disables the initiation limiter. Non-numeric or negative values are treated as 0. Configuration only: the SDK does not enforce this setting yet.',
  },
  CAMUNDA_SDK_INITIATION_OVERFLOW: {
    type: 'string',
    default: 'FAIL_FAST',
    doc: 'What an initiating call does when CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT is reached: FAIL_FAST (default) or BLOCK (case-insensitive). Any other value is treated as FAIL_FAST. Configuration only: the SDK does not enforce this setting yet.',
  },
  CAMUNDA_SDK_INITIATION_MAX_WAIT_MS: {
    type: 'string',
    default: '0',
    doc: 'With CAMUNDA_SDK_INITIATION_OVERFLOW=BLOCK, the longest an initiating call waits for a slot (ms). Default 0. Non-numeric or negative values are treated as 0. Configuration only: the SDK does not enforce this setting yet.',
  },
  CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: {
    type: 'boolean',
    default: false,
    doc: 'Retry non-idempotent creates (createProcessInstance, createDeployment, publishMessage, broadcastSignal) after an unknown outcome (HTTP 502/504, or a transport error after the request was sent) using the CAMUNDA_SDK_HTTP_RETRY_* backoff and budget. A retry may apply the call twice (e.g. start a second process instance). Default false: they are not retried and raise an OutcomeUnknownSdkError. The retryUnknownOutcome client option overrides this.',
  },
  CAMUNDA_JOB_COMMAND_RETRY_UNFENCED: {
    type: 'enum',
    choices: ['off', 'within-lease'] as const,
    default: 'off',
    doc: 'Retry of failJob/throwJobError without a job lease token after an unknown outcome (504, timeout, reset after send). "off" (default): never. "within-lease": only until the job deadline minus CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS. A JobWorkerConfig.jobCommandRetry option overrides this per worker.',
  },
  CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS: {
    type: 'int',
    default: 2000,
    doc: 'Margin in ms before the job deadline at which "within-lease" job-command retries stop.',
  },
  // Worker defaults (heritable to all workers created via createJobWorker/createThreadedJobWorker)
  CAMUNDA_WORKER_TIMEOUT: {
    type: 'int',
    doc: 'Default job timeout in ms for all workers. Individual JobWorkerConfig.jobTimeoutMs overrides this.',
  },
  CAMUNDA_WORKER_MAX_CONCURRENT_JOBS: {
    type: 'int',
    doc: 'Default max parallel jobs for all workers. Individual JobWorkerConfig.maxParallelJobs overrides this.',
  },
  CAMUNDA_WORKER_REQUEST_TIMEOUT: {
    type: 'signedInt',
    doc: 'Default long-poll timeout in ms for all workers. Negative values cause activation to complete immediately when no jobs are available. Individual JobWorkerConfig.pollTimeoutMs overrides this.',
  },
  CAMUNDA_WORKER_NAME: {
    type: 'string',
    doc: 'Default worker name for all workers. Individual JobWorkerConfig.workerName overrides this.',
  },
  CAMUNDA_WORKER_TRANSPORT: {
    type: 'enum',
    choices: ['rest', 'auto', 'falcon'] as const,
    default: 'rest',
    doc: 'Experimental, for internal testing only. Job worker transport: rest, falcon, or auto (falcon if offered).',
    // Experimental, internal testing only: left out of the generated CONFIG_REFERENCE.
    internal: true,
  },
  CAMUNDA_FALCON_CONNECT_TIMEOUT_MS: {
    type: 'int',
    default: 30000,
    doc: 'Experimental, for internal testing only. Timeout in ms for one Falcon connect/handshake attempt; failures retry with backoff.',
    // Experimental, internal testing only: left out of the generated CONFIG_REFERENCE.
    internal: true,
  },
  CAMUNDA_WORKER_STARTUP_JITTER_MAX_SECONDS: {
    type: 'int',
    doc: 'Default startup jitter in seconds for all workers. Individual JobWorkerConfig.startupJitterMaxSeconds overrides this.',
  },
} as const;

export type EnvVarKey = keyof typeof SCHEMA;

// Map schema primitive to TS type
type PrimitiveType<T> = T extends { type: 'string' }
  ? string
  : T extends { type: 'boolean' }
    ? boolean
    : T extends { type: 'int' | 'signedInt' }
      ? number
      : T extends { type: 'enum'; choices: readonly (infer C)[] }
        ? C
        : never;

export type EnvVarValue<K extends EnvVarKey> = PrimitiveType<(typeof SCHEMA)[K]>;

/** Keys declared `secret: true` in the schema. */
export type SecretEnvVarKey = {
  [K in EnvVarKey]: (typeof SCHEMA)[K] extends { secret: true } ? K : never;
}[EnvVarKey];

// Flat overrides (strongly typed values). Secret keys also accept a `Secret` (or any
// structurally compatible holder, e.g. one from `@camunda8/sdk`), so a credential can be
// handed over without ever becoming a plain string.
export type EnvOverrides = Partial<{
  [K in EnvVarKey]: K extends SecretEnvVarKey ? EnvVarValue<K> | SecretLike : EnvVarValue<K>;
}>;

// Secret metadata accessor
export function isSecret(key: EnvVarKey): boolean {
  return !!(SCHEMA as any)[key].secret;
}
export function requiredWhen(key: EnvVarKey): { key: EnvVarKey; equals: string } | undefined {
  return (SCHEMA as any)[key].requiredWhen;
}
// Legacy env var names accepted as fallbacks for a canonical key (declared in SCHEMA).
export function aliases(key: EnvVarKey): readonly string[] {
  return (SCHEMA as any)[key].aliases ?? [];
}
export function defaultValue(key: EnvVarKey): any {
  return (SCHEMA as any)[key].default;
}
export function schemaEntry(key: EnvVarKey) {
  return (SCHEMA as any)[key];
}
export function allKeys(): EnvVarKey[] {
  return Object.keys(SCHEMA) as EnvVarKey[];
}
