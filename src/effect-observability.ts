// Effect observability for the `/effect` subpath: `Metric`s, tracing spans with W3C
// `traceparent` propagation, and a bridge from the SDK logger to Effect's `Logger`.
//
// Direction of dependency (issue #470): `effect` is an OPTIONAL peer dependency and the
// main `.` entry must stay Effect-free (`tests/dist-usage.smoke.mjs`). So nothing in
// `src/runtime/*` calls `Metric`/`Tracer`/`Logger`. Instead this module *consumes* the
// framework-neutral instrumentation the runtime already exposes:
//   - `TelemetryHooks` (`http.start`/`http.end`/`http.error`, and `retry` with `domain: 'http'`)
//     → HTTP metrics, plus span events/attributes on the span that sent the request
//     (correlated through the `traceparent` header the event carries);
//   - `getBackpressureState()` → backpressure gauges;
//   - `CamundaOptions.log.transport` → Effect `Logger`;
//   - `OperationOptions.headers` → the `traceparent` of the active Effect span.
//
// Telemetry hooks and the log transport fire *outside* any fiber. Their Effect work runs
// synchronously against the services (`MetricRegistry`, `Logger`, …) of the fiber that
// started the operation when the event can be correlated to one, and otherwise against
// the services captured when the client was built (`layer()` captures the services of the
// fiber building the layer; `createCamundaEffectClient()` uses the defaults).

import { Context, Effect, Metric, type Tracer } from 'effect';
import type { LogEvent, LogLevel, LogTransport } from './runtime/logger';
import type {
  TelemetryHooks,
  TelemetryHttpEndEvent,
  TelemetryHttpErrorEvent,
  TelemetryHttpStartEvent,
  TelemetryRetryEvent,
} from './runtime/telemetry';

// --- Metrics --------------------------------------------------------------------

const DURATION_BOUNDARIES_MS = Metric.exponentialBoundaries({ start: 1, factor: 2, count: 16 });

/**
 * The Effect `Metric`s the `/effect` client and worker record. Read them with
 * `Metric.value` / `Metric.snapshot`, or export them with any Effect metrics exporter.
 *
 * Attributes:
 * - HTTP metrics: `method`, `status_class` (`2xx`…`5xx`, or `network` / `abort`).
 * - Operation metrics: `operation` (the client method name), `outcome` (`success` / `failure`).
 * - Retry metric: `operation`, `reason`.
 * - Job metrics: `job_type`.
 */
export const CamundaMetrics = {
  /** HTTP attempts sent by the SDK (each retry is one more attempt). */
  httpRequests: Metric.counter('camunda_http_requests_total', {
    description: 'HTTP attempts sent by the Camunda SDK, by method and status class',
    incremental: true,
  }),
  /** HTTP retries scheduled by the SDK's retry policy. */
  httpRetries: Metric.counter('camunda_http_retries_total', {
    description: 'HTTP retries scheduled by the Camunda SDK, by operation and reason',
    incremental: true,
  }),
  /** Duration of one HTTP attempt, in milliseconds. */
  httpRequestDuration: Metric.histogram('camunda_http_request_duration_ms', {
    description: 'Duration of one HTTP attempt in milliseconds',
    boundaries: DURATION_BOUNDARIES_MS,
  }),
  /**
   * Duration of one client operation in milliseconds, including retries and
   * backpressure waits. With `operation=activateJobs` it is the activation round trip.
   */
  operationDuration: Metric.histogram('camunda_operation_duration_ms', {
    description: 'Duration of one Camunda client operation in milliseconds',
    boundaries: DURATION_BOUNDARIES_MS,
  }),
  /** Backpressure concurrency cap. `-1` while the gate is unlimited (not capping). */
  backpressurePermitsMax: Metric.gauge('camunda_backpressure_permits_max', {
    description: 'Backpressure concurrency cap (-1 = unlimited)',
  }),
  /** Permits currently held against the backpressure cap. */
  backpressurePermitsCurrent: Metric.gauge('camunda_backpressure_permits_current', {
    description: 'Permits currently held against the backpressure cap',
  }),
  /** Calls queued waiting for a backpressure permit. */
  backpressureWaiters: Metric.gauge('camunda_backpressure_waiters', {
    description: 'Calls queued waiting for a backpressure permit',
  }),
  /** Backpressure severity: `0` healthy, `1` soft, `2` severe. */
  backpressureSeverity: Metric.gauge('camunda_backpressure_severity', {
    description: 'Backpressure severity (0 healthy, 1 soft, 2 severe)',
  }),
  /** Current backoff delay applied before acquiring a permit at the floor, in ms. */
  backpressureBackoffMs: Metric.gauge('camunda_backpressure_backoff_ms', {
    description: 'Backpressure backoff delay in milliseconds',
  }),
  /** Jobs activated by the Effect worker. */
  jobsActivated: Metric.counter('camunda_jobs_activated_total', {
    description: 'Jobs activated by the Effect worker',
    incremental: true,
  }),
  /** Jobs the handler completed (`completeJob` sent). */
  jobsCompleted: Metric.counter('camunda_jobs_completed_total', {
    description: 'Jobs completed by the Effect worker',
    incremental: true,
  }),
  /** Jobs failed back with a `RetryableJobError` (`failJob` sent). */
  jobsFailed: Metric.counter('camunda_jobs_failed_total', {
    description: 'Jobs failed (retryable) by the Effect worker',
    incremental: true,
  }),
  /** Jobs ended with a `TerminalJobError` (`throwJobError` sent). */
  jobsTerminal: Metric.counter('camunda_jobs_terminal_total', {
    description: 'Jobs ended with a terminal error by the Effect worker',
    incremental: true,
  }),
  /** Jobs whose handler died with an unexpected defect. */
  jobsDefect: Metric.counter('camunda_jobs_defect_total', {
    description: 'Jobs whose handler raised an unexpected defect',
    incremental: true,
  }),
  /** Job handler duration (including in-process retries), in milliseconds. */
  jobHandlerDuration: Metric.histogram('camunda_job_handler_duration_ms', {
    description: 'Job handler duration in milliseconds',
    boundaries: DURATION_BOUNDARIES_MS,
  }),
} as const;

/** The backpressure snapshot shape of `CamundaClient.getBackpressureState()`. */
export interface BackpressureStateLike {
  severity: string;
  permitsMax: number | null;
  permitsCurrent: number;
  waiters: number;
  backoffMs?: number;
}

const SEVERITY_LEVEL: Record<string, number> = { healthy: 0, soft: 1, severe: 2 };

/** Set the backpressure gauges from one state snapshot. */
export function recordBackpressureState(state: BackpressureStateLike): Effect.Effect<void> {
  return Effect.all(
    [
      Metric.update(CamundaMetrics.backpressurePermitsMax, state.permitsMax ?? -1),
      Metric.update(CamundaMetrics.backpressurePermitsCurrent, state.permitsCurrent),
      Metric.update(CamundaMetrics.backpressureWaiters, state.waiters),
      Metric.update(CamundaMetrics.backpressureSeverity, SEVERITY_LEVEL[state.severity] ?? 0),
      Metric.update(CamundaMetrics.backpressureBackoffMs, state.backoffMs ?? 0),
    ],
    { discard: true }
  );
}

function statusClass(status: number): string {
  return Number.isFinite(status) && status >= 100 && status < 600
    ? `${Math.floor(status / 100)}xx`
    : 'unknown';
}

// --- Options --------------------------------------------------------------------

/** Observability switches for the Effect client. Everything is on by default. */
export interface CamundaEffectObservabilityOptions {
  /** Record {@link CamundaMetrics}. Default `true`. */
  readonly metrics?: boolean;
  /** Wrap every operation in an `Effect.withSpan` span. Default `true`. */
  readonly tracing?: boolean;
  /**
   * Send the active span's context as a W3C `traceparent` header, so server-side spans
   * link to the calling fiber. Default `true` (only applies when `tracing` is on).
   */
  readonly propagateTraceContext?: boolean;
  /**
   * Where SDK log events go: `'effect'` routes them into Effect's `Logger` (one logging
   * pipeline with your Effect program); `'sdk'` keeps the SDK's own console/transport
   * output. Default `'effect'`, unless you pass your own `log.transport`, which then wins.
   */
  readonly logs?: 'effect' | 'sdk';
}

// --- Trace context ----------------------------------------------------------------

const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

/**
 * Render a span as a W3C `traceparent` header value
 * (`00-<trace-id>-<parent-id>-<flags>`), or `undefined` when its ids are not valid
 * W3C ids (e.g. a custom tracer with another id format, or an all-zero id).
 */
export function toTraceparent(span: {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
}): string | undefined {
  const traceId = span.traceId.toLowerCase();
  const spanId = span.spanId.toLowerCase();
  if (!TRACE_ID.test(traceId) || !SPAN_ID.test(spanId)) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return `00-${traceId}-${spanId}-${span.sampled ? '01' : '00'}`;
}

/** The parent-id (span id) of a `traceparent` value. */
function spanIdOf(traceparent: string | undefined): string | undefined {
  if (!traceparent) return undefined;
  const parts = traceparent.split('-');
  return parts.length >= 4 ? parts[2] : undefined;
}

// --- Bridge ---------------------------------------------------------------------

interface InFlight {
  readonly span: Tracer.Span;
  readonly context: Context.Context<never>;
  /** The `traceparent` the SDK put on this operation's requests (for correlation). */
  readonly traceparent: string | undefined;
  /** HTTP attempts seen so far for this operation (1-based once the first starts). */
  attempts: number;
}

/**
 * Key under which the Effect client exposes its resolved observability switches to the
 * other `/effect` modules (the worker reads `metrics`). Not part of the public API.
 * @internal
 */
export const OBSERVABILITY_SETTINGS: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/effect-observability-settings'
);

/** Resolved observability switches of an Effect client. @internal */
export interface ObservabilitySettings {
  readonly metrics: boolean;
  readonly tracing: boolean;
  readonly propagate: boolean;
}

/** Whether the given Effect client records metrics (default on when unknown). @internal */
export function metricsEnabled(client: unknown): boolean {
  const s = (client as { [OBSERVABILITY_SETTINGS]?: ObservabilitySettings } | undefined)?.[
    OBSERVABILITY_SETTINGS
  ];
  return s ? s.metrics : true;
}

/**
 * Per-client state connecting out-of-fiber runtime events to Effect. Internal to the
 * `/effect` subpath.
 * @internal
 */
export class ObservabilityBridge {
  readonly metrics: boolean;
  readonly tracing: boolean;
  readonly propagate: boolean;
  private fallback: Context.Context<never> = Context.empty();
  private readonly inFlight = new Map<string, InFlight>();

  constructor(opts: CamundaEffectObservabilityOptions = {}) {
    this.metrics = opts.metrics !== false;
    this.tracing = opts.tracing !== false;
    this.propagate = this.tracing && opts.propagateTraceContext !== false;
  }

  /** Services used for events that cannot be tied to an in-flight operation. */
  setFallbackContext(context: Context.Context<never>): void {
    this.fallback = context;
  }

  /**
   * Register an operation's span so HTTP events carrying its `traceparent` find it.
   * `traceparent` is the value the SDK attaches to the operation's requests; it is used
   * for correlation even when propagation is off (then {@link stripFetch} removes it
   * before the request reaches the wire).
   */
  track(span: Tracer.Span, context: Context.Context<never>, traceparent?: string): () => void {
    this.inFlight.set(span.spanId, { span, context, traceparent, attempts: 0 });
    return () => {
      if (this.inFlight.get(span.spanId)?.span === span) this.inFlight.delete(span.spanId);
    };
  }

  private lookup(traceparent: string | undefined): InFlight | undefined {
    const id = spanIdOf(traceparent);
    return id ? this.inFlight.get(id) : undefined;
  }

  /**
   * When propagation is off, wrap the transport `fetch` so the correlation-only
   * `traceparent` the client attached is removed before the request is sent. Only a
   * value belonging to a tracked in-flight operation is removed; a `traceparent` the
   * caller set themselves passes through. Returns `base` unchanged when propagating.
   */
  stripFetch(base: typeof fetch | undefined): typeof fetch | undefined {
    if (this.propagate || !this.tracing) return base;
    const isOurs = (v: string | null | undefined) => {
      if (!v) return false;
      const hit = this.lookup(v);
      return !!hit && hit.traceparent === v;
    };
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const f = base ?? globalThis.fetch;
      let nextInput = input;
      let nextInit = init;
      try {
        if (init?.headers !== undefined) {
          const h = new Headers(init.headers);
          if (isOurs(h.get('traceparent'))) {
            h.delete('traceparent');
            nextInit = { ...init, headers: h };
          }
        }
        if (typeof Request !== 'undefined' && input instanceof Request) {
          if (isOurs(input.headers.get('traceparent'))) {
            const h = new Headers(input.headers);
            h.delete('traceparent');
            nextInput = new Request(input, { headers: h });
          }
        }
      } catch {
        /* unreadable headers: send as-is */
      }
      return f(nextInput, nextInit);
    }) as typeof fetch;
  }

  /** Run a synchronous Effect against the given services; never throws. */
  private run(context: Context.Context<never>, effect: Effect.Effect<void>): void {
    try {
      Effect.runSyncWith(context)(effect);
    } catch {
      /* observability must never break a call */
    }
  }

  /** Telemetry hooks feeding metrics and span events, chained before the user's hooks. */
  hooks(user?: TelemetryHooks): TelemetryHooks {
    const onStart = (e: TelemetryHttpStartEvent) => {
      const hit = this.lookup(e.traceparent);
      if (hit) {
        // The runtime's own per-request `attempt` is not tied to the retry loop, so the
        // ordinal is counted here: each HTTP start of a tracked operation is one attempt.
        hit.attempts += 1;
        hit.span.event('http.start', BigInt(e.ts) * 1_000_000n, {
          'http.request.method': e.method,
          'http.request.attempt': hit.attempts,
          'url.full': e.url,
        });
      }
    };
    const onEnd = (e: TelemetryHttpEndEvent | TelemetryHttpErrorEvent) => {
      const hit = this.lookup(e.traceparent);
      const cls = e.type === 'http.end' ? statusClass(e.status) : e.errorKind;
      if (hit) {
        const attempt = Math.max(hit.attempts, 1);
        const attrs: Record<string, unknown> = {
          'http.request.method': e.method,
          'http.request.attempt': attempt,
          'camunda.http.duration_ms': e.durationMs,
          'camunda.request_id': e.requestId,
        };
        if (e.type === 'http.end') {
          attrs['http.response.status_code'] = e.status;
          hit.span.attribute('http.response.status_code', e.status);
        } else {
          attrs['error.type'] = e.errorKind;
          attrs['error.message'] = e.message;
        }
        hit.span.attribute('http.request.method', e.method);
        hit.span.attribute('url.full', e.url);
        hit.span.attribute('camunda.http.attempts', attempt);
        if (e.correlationId) hit.span.attribute('camunda.correlation_id', e.correlationId);
        hit.span.event(e.type, BigInt(e.ts) * 1_000_000n, attrs);
      }
      if (this.metrics) {
        this.run(
          hit?.context ?? this.fallback,
          Effect.all(
            [
              Metric.update(
                Metric.withAttributes(CamundaMetrics.httpRequests, {
                  method: e.method,
                  status_class: cls,
                }),
                1
              ),
              Metric.update(
                Metric.withAttributes(CamundaMetrics.httpRequestDuration, {
                  method: e.method,
                  status_class: cls,
                }),
                e.durationMs
              ),
            ],
            { discard: true }
          )
        );
      }
    };
    const onRetry = (e: TelemetryRetryEvent) => {
      if (!this.metrics || e.domain !== 'http') return;
      this.run(
        this.fallback,
        Metric.update(
          Metric.withAttributes(CamundaMetrics.httpRetries, {
            operation: e.operationId ?? 'unknown',
            reason: e.reason,
          }),
          1
        )
      );
    };
    const safe =
      <E>(mine: (e: E) => void, theirs?: (e: E) => void) =>
      (e: E) => {
        try {
          mine(e);
        } catch {
          /* observability must never break a call */
        }
        theirs?.(e);
      };
    return {
      ...user,
      beforeRequest: safe(onStart, user?.beforeRequest?.bind(user)),
      afterResponse: safe(onEnd, user?.afterResponse?.bind(user)),
      requestError: safe(onEnd, user?.requestError?.bind(user)),
      retry: safe(onRetry, user?.retry?.bind(user)),
    };
  }

  /** A log transport that forwards SDK log events into Effect's `Logger`. */
  logTransport(): LogTransport {
    return (evt: LogEvent) => {
      if (evt.level === 'silent') return;
      const message = evt.code ? [`${evt.code}:`, ...evt.args] : evt.args;
      const annotations: Record<string, unknown> = { 'camunda.scope': evt.scope };
      if (evt.code) annotations['camunda.code'] = evt.code;
      if (evt.data !== undefined) annotations['camunda.data'] = evt.data;
      this.run(
        this.fallback,
        Effect.logWithLevel(toSeverity(evt.level))(...message).pipe(
          Effect.annotateLogs(annotations)
        )
      );
    };
  }
}

function toSeverity(
  level: Exclude<LogLevel, 'silent'>
): 'Error' | 'Warn' | 'Info' | 'Debug' | 'Trace' {
  switch (level) {
    case 'error':
      return 'Error';
    case 'warn':
      return 'Warn';
    case 'info':
      return 'Info';
    case 'debug':
      return 'Debug';
    default:
      return 'Trace';
  }
}
