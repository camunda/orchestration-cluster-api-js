# Configuration Reference

| Key | Type | Default | Requirement | Flags | Description |
|-----|------|---------|-------------|-------|-------------|
| `CAMUNDA_REST_ADDRESS` | string | `http://localhost:8080/v2` | Optional |  | Base REST endpoint address. Legacy alias: ZEEBE_REST_ADDRESS (used only when CAMUNDA_REST_ADDRESS is unset). |
| `CAMUNDA_REST_ADDRESS_EXACT` | boolean | `false` | Optional |  | Disable the automatic /v2 suffix so CAMUNDA_REST_ADDRESS is used as the base path. The value is still normalized (surrounding whitespace and trailing slashes are trimmed) — this option only suppresses the /v2 append, it does not preserve the address byte-for-byte. Useful for gateway/reverse-proxy deployments whose base path does not follow the /v2 convention. |
| `CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS` | int | `3` | Optional |  | Maximum total HTTP attempts (including the initial attempt) for transient failures (429,503, network). |
| `CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS` | int | `100` | Optional |  | Base delay in milliseconds for exponential backoff (full jitter) for HTTP retries. |
| `CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS` | int | `2000` | Optional |  | Maximum delay cap in milliseconds for HTTP retry backoff. |
| `CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS` | int | `45000` | Optional |  | Node only: idle keep-alive timeout in milliseconds for pooled HTTP connections of the client's shared undici Agent (matches the Java client default). |
| `CAMUNDA_SDK_HTTP_MAX_CONNECTIONS` | signedInt | `100` | Optional |  | Node only: maximum number of HTTP connections per origin in the client's shared undici Agent. Shared by every worker and by token fetches of the client. It is also the cap on REST calls in flight: the SDK admits at most this many at once, so no call waits in the HTTP library's own queue (see CAMUNDA_SDK_HTTP_POOL_OVERFLOW). 0 or a negative value removes the limit. |
| `CAMUNDA_SDK_HTTP_POOL_OVERFLOW` | enum(BLOCK \| FAIL_FAST) | `BLOCK` | Optional |  | Node only: what a REST call does when CAMUNDA_SDK_HTTP_MAX_CONNECTIONS calls are already in flight on the client. BLOCK (default): wait in the SDK for a free connection, up to CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS, then fail. FAIL_FAST: fail at once. The call is never queued inside the HTTP library. |
| `CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS` | int | `600000` | Optional |  | Node only: with CAMUNDA_SDK_HTTP_POOL_OVERFLOW=BLOCK, how long (ms) a REST call waits for a free connection before it fails. 0 fails at once, like FAIL_FAST. Capped at 600000. |
| `CAMUNDA_TOKEN_AUDIENCE` | string | `zeebe.camunda.io` | Optional |  | Token audience for OAuth flows. |
| `CAMUNDA_CLIENT_ID` | string | — | When CAMUNDA_AUTH_STRATEGY=OAUTH |  | OAuth client id (required when CAMUNDA_AUTH_STRATEGY=OAUTH). |
| `CAMUNDA_CLIENT_SECRET` | string | — | When CAMUNDA_AUTH_STRATEGY=OAUTH | secret | OAuth client secret (required when CAMUNDA_AUTH_STRATEGY=OAUTH). |
| `CAMUNDA_OAUTH_URL` | string | `https://login.cloud.camunda.io/oauth/token` | Optional |  | OAuth token URL. |
| `CAMUNDA_OAUTH_GRANT_TYPE` | string | `client_credentials` | Optional |  | OAuth grant type. |
| `CAMUNDA_OAUTH_SCOPE` | string | — | No default |  | Optional OAuth scope (space-separated). |
| `CAMUNDA_OAUTH_TIMEOUT_MS` | int | `5000` | Optional |  | Timeout in ms for OAuth token fetch. |
| `CAMUNDA_OAUTH_RETRY_MAX` | int | `5` | Optional |  | Maximum OAuth token fetch attempts (including initial). |
| `CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS` | int | `1000` | Optional |  | Base delay (ms) for first retry (exponential backoff). |
| `CAMUNDA_OAUTH_CACHE_DIR` | string | — | No default |  | Directory for disk caching OAuth tokens (Node only). |
| `CAMUNDA_AUTH_STRATEGY` | enum(NONE \| OAUTH \| BASIC \| BEARER) | `NONE` | Optional |  | Authentication strategy. |
| `CAMUNDA_BASIC_AUTH_USERNAME` | string | — | When CAMUNDA_AUTH_STRATEGY=BASIC |  | Basic auth username (required when CAMUNDA_AUTH_STRATEGY=BASIC). |
| `CAMUNDA_BASIC_AUTH_PASSWORD` | string | — | When CAMUNDA_AUTH_STRATEGY=BASIC | secret | Basic auth password (required when CAMUNDA_AUTH_STRATEGY=BASIC). |
| `CAMUNDA_BEARER_TOKEN` | string | — | When CAMUNDA_AUTH_STRATEGY=BEARER | secret | Static bearer token sent as `Authorization: Bearer <token>` on every request (required when CAMUNDA_AUTH_STRATEGY=BEARER; selects BEARER automatically when CAMUNDA_AUTH_STRATEGY is unset and no OAuth credentials are configured). Not refreshed. |
| `CAMUNDA_USER_AGENT` | string | — | No default |  | Application user agent appended after the SDK identifier (camunda-orchestration-sdk-js/<version>) in the User-Agent header. Never replaces the SDK identifier. |
| `CAMUNDA_SDK_VALIDATION` | string | `req:none,res:none` | Optional |  | Validation mini-language controlling req/res modes. |
| `CAMUNDA_SDK_LOG_LEVEL` | enum(silent \| error \| warn \| info \| debug \| trace \| silly) | `info` | Optional |  | SDK log level. "silly" adds unsafe deep diagnostics including HTTP request and response bodies. |
| `CAMUNDA_SDK_TELEMETRY_LOG` | boolean | `false` | Optional |  | Emit telemetry (auth/http/retry) events to the SDK logger automatically (no code). |
| `CAMUNDA_SDK_TELEMETRY_CORRELATION` | boolean | `false` | Optional |  | Enable correlation context (withCorrelation helper) when auto telemetry logging is on. |
| `CAMUNDA_MTLS_CERT_PATH` | string | — | No default |  | Path to client certificate (PEM) for mTLS. |
| `CAMUNDA_MTLS_KEY_PATH` | string | — | No default |  | Path to client private key (PEM) for mTLS. |
| `CAMUNDA_MTLS_CA_PATH` | string | — | No default |  | Path to CA certificate bundle (PEM) for mTLS. |
| `CAMUNDA_MTLS_KEY_PASSPHRASE` | string | — | No default | secret | Optional passphrase for encrypted private key. |
| `CAMUNDA_MTLS_CERT` | string | — | No default |  | Inline PEM client certificate. |
| `CAMUNDA_MTLS_KEY` | string | — | No default | secret | Inline PEM client private key. |
| `CAMUNDA_MTLS_CA` | string | — | No default |  | Inline PEM CA bundle. |
| `CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS` | int | `500` | Optional |  | Default poll interval (ms) for eventually consistent endpoint polling. |
| `CAMUNDA_DEFAULT_TENANT_ID` | string | `<default>` | Optional |  | Default tenant id applied to operations when an explicit tenantId is not provided (branded TenantId). |
| `CAMUNDA_TENANT_IDS` | string | — | No default |  | Comma-separated job worker tenant ids. |
| `CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX` | int | `16` | Optional |  | Initial concurrency cap. 16 (default) pre-caps at t=0. 0 means unlimited until the first 429/503, then bootstrap 16 and soft-scale. |
| `CAMUNDA_SDK_BACKPRESSURE_SOFT_FACTOR` | int | `70` | Optional |  | Percentage (integer) multiplier applied to permits on soft backpressure event (e.g. 70 => 0.7x). |
| `CAMUNDA_SDK_BACKPRESSURE_SEVERE_FACTOR` | int | `50` | Optional |  | Percentage multiplier applied when escalating to severe (e.g. 50 => 0.5x). |
| `CAMUNDA_SDK_BACKPRESSURE_RECOVERY_INTERVAL_MS` | int | `1000` | Optional |  | Interval in ms between passive recovery checks while healthy hints observed. |
| `CAMUNDA_SDK_BACKPRESSURE_RECOVERY_STEP` | int | `1` | Optional |  | Permits regained per recovery interval until reaching bootstrap cap. |
| `CAMUNDA_SDK_BACKPRESSURE_DECAY_QUIET_MS` | int | `2000` | Optional |  | Quiet period (ms) without backpressure signals required to downgrade severity. |
| `CAMUNDA_SDK_BACKPRESSURE_FLOOR` | int | `1` | Optional |  | Minimum floor concurrency when degraded. |
| `CAMUNDA_SDK_BACKPRESSURE_SEVERE_THRESHOLD` | int | `3` | Optional |  | Consecutive backpressure events required to enter severe state. |
| `CAMUNDA_SDK_BACKPRESSURE_MAX_WAITERS` | int | `1000` | Optional |  | Maximum number of queued waiters before fail-fast rejection to prevent unbounded memory growth. |
| `CAMUNDA_SDK_BACKPRESSURE_HEALTHY_RECOVERY_MULTIPLIER` | int | `150` | Optional |  | Percentage (integer) multiplicative growth factor for permits during healthy recovery (e.g. 150 => 1.5x). Applied each recovery interval once severity is healthy. |
| `CAMUNDA_SDK_BACKPRESSURE_UNLIMITED_AFTER_HEALTHY_MS` | int | `30000` | Optional |  | Sustained healthy period (ms) after which permits return to unlimited (no cap). |
| `CAMUNDA_SDK_BACKPRESSURE_PROFILE` | enum(BALANCED \| CONSERVATIVE \| AGGRESSIVE \| LEGACY) | `BALANCED` | Optional |  | Preset profile for backpressure tuning (LEGACY = observe-only, no gating; other profiles enable adaptive global concurrency control). |
| `CAMUNDA_SUPPORT_LOG_ENABLED` | boolean | `false` | Optional |  | Enable creation of a support log file with environment & configuration diagnostics (Node-only). |
| `CAMUNDA_SUPPORT_LOG_FILE_PATH` | string | — | No default |  | Override support log output file path (default: ./camunda-support.log in current working directory). |
| `CAMUNDA_SUPPORT_LOGGER` | boolean | `false` | Optional |  | Alias for CAMUNDA_SUPPORT_LOG_ENABLED (deprecated). |
| `CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE` | boolean | `false` | Optional |  | Retry initiating calls (createProcessInstance, createDeployment, publishMessage, broadcastSignal) on HTTP 429/503 using the CAMUNDA_SDK_HTTP_RETRY_* backoff and budget. Default false: they are sent once and raise a BackpressureSdkError. The retryInitiationBackpressure client option overrides this. |
| `CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT` | string | `0` | Optional |  | Maximum concurrent initiating calls (createProcessInstance, createDeployment, publishMessage, broadcastSignal). 0 (default) disables the initiation limiter. Non-numeric or negative values are treated as 0. Configuration only: the SDK does not enforce this setting yet. |
| `CAMUNDA_SDK_INITIATION_OVERFLOW` | string | `FAIL_FAST` | Optional |  | What an initiating call does when CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT is reached: FAIL_FAST (default) or BLOCK (case-insensitive). Any other value is treated as FAIL_FAST. Configuration only: the SDK does not enforce this setting yet. |
| `CAMUNDA_SDK_INITIATION_MAX_WAIT_MS` | string | `0` | Optional |  | With CAMUNDA_SDK_INITIATION_OVERFLOW=BLOCK, the longest an initiating call waits for a slot (ms). Default 0. Non-numeric or negative values are treated as 0. Configuration only: the SDK does not enforce this setting yet. |
| `CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME` | boolean | `false` | Optional |  | Retry non-idempotent creates (createProcessInstance, createDeployment, publishMessage, broadcastSignal) after an unknown outcome (HTTP 502/504, or a transport error after the request was sent) using the CAMUNDA_SDK_HTTP_RETRY_* backoff and budget. A retry may apply the call twice (e.g. start a second process instance). Default false: they are not retried and raise an OutcomeUnknownSdkError. The retryUnknownOutcome client option overrides this. |
| `CAMUNDA_JOB_COMMAND_RETRY_UNFENCED` | enum(off \| within-lease) | `off` | Optional |  | Retry of failJob/throwJobError without a job lease token after an unknown outcome (504, timeout, reset after send). "off" (default): never. "within-lease": only until the job deadline minus CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS. A JobWorkerConfig.jobCommandRetry option overrides this per worker. |
| `CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS` | int | `2000` | Optional |  | Margin in ms before the job deadline at which "within-lease" job-command retries stop. |
| `CAMUNDA_WORKER_TIMEOUT` | int | — | No default |  | Default job timeout in ms for all workers. Individual JobWorkerConfig.jobTimeoutMs overrides this. |
| `CAMUNDA_WORKER_MAX_CONCURRENT_JOBS` | int | — | No default |  | Default max parallel jobs for all workers. Individual JobWorkerConfig.maxParallelJobs overrides this. |
| `CAMUNDA_WORKER_REQUEST_TIMEOUT` | signedInt | — | No default |  | Default long-poll timeout in ms for all workers. Negative values cause activation to complete immediately when no jobs are available. Individual JobWorkerConfig.pollTimeoutMs overrides this. |
| `CAMUNDA_WORKER_NAME` | string | — | No default |  | Default worker name for all workers. Individual JobWorkerConfig.workerName overrides this. |
| `CAMUNDA_WORKER_STARTUP_JITTER_MAX_SECONDS` | int | — | No default |  | Default startup jitter in seconds for all workers. Individual JobWorkerConfig.startupJitterMaxSeconds overrides this. |
