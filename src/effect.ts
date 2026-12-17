// First-class Effect adapter for the Camunda client.
//
// Mirrors the Promise-based `CamundaClient` surface, mapping every method to an
// `Effect.Effect<Awaited<R>, DomainError, never>` via the same `Proxy` +
// method-memoization trick the former functional adapter used (it already handles
// `CancelablePromise`/sync returns via `isPromiseLike`).
//
// `effect` is an OPTIONAL peer dependency: importing this module (the `./effect`
// subpath) is the only way to pull `effect` into the runtime graph. The main `.`
// entry never imports it, so Promise-first users are never forced to adopt Effect.

import {
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Layer,
  Metric,
  Schedule,
  Stream,
  type Tracer,
} from 'effect';
import {
  type BackpressureStateLike,
  type CamundaEffectObservabilityOptions,
  CamundaMetrics,
  OBSERVABILITY_SETTINGS,
  ObservabilityBridge,
  type ObservabilitySettings,
  recordBackpressureState,
  toTraceparent,
} from './effect-observability';
import { type CamundaClient, type CamundaOptions, createCamundaClient } from './gen/CamundaClient';
import {
  EventualConsistencyTimeoutError as RuntimeEventualConsistencyTimeoutError,
  CamundaValidationError as RuntimeValidationError,
} from './runtime/errors';
import type { ConsistencyOptions } from './runtime/eventual';
import { OPERATION_KEY_HEADER } from './runtime/operationKeyHeader';
import {
  nextPageRequest,
  type PaginationMode,
  type Paginator,
  type SearchBody,
  type SearchResponse,
} from './runtime/pagination';
import type { SearchPaginateOptions } from './runtime/searchPagination';

// --- Tagged domain errors -------------------------------------------------------
//
// Modeled as `Data.TaggedError` classes so callers discriminate with
// `Effect.catchTag` / `Effect.catchTags` instead of a hand-rolled classification
// switch. Each carries a stable `_tag` literal.

/** A request/response validation failure surfaced by the SDK. */
export class CamundaValidationError extends Data.TaggedError('CamundaValidationError')<{
  readonly side: 'request' | 'response';
  readonly operationId?: string;
  readonly summary: string;
  readonly issues: string[];
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** An eventual-consistency poll that did not converge within its budget. */
export class EventualConsistencyTimeout extends Data.TaggedError('EventualConsistencyTimeout')<{
  readonly attempts?: number;
  readonly elapsedMs?: number;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** An HTTP-level failure (non-2xx / transport carrying a status). */
export class HttpError extends Data.TaggedError('HttpError')<{
  readonly status?: number;
  readonly body?: unknown;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Any other thrown value that does not map to a more specific tag. */
export class CamundaGenericError extends Data.TaggedError('CamundaGenericError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** The typed error channel for every Effect the client produces. */
export type DomainError =
  CamundaValidationError | EventualConsistencyTimeout | HttpError | CamundaGenericError;

/** The tag literals of the {@link DomainError} union. */
export type DomainErrorTag = DomainError['_tag'];

// Narrow an arbitrary thrown value into the tagged `DomainError` union.
function toDomainError(err: unknown): DomainError {
  if (err instanceof RuntimeValidationError) {
    return new CamundaValidationError({
      side: err.side,
      operationId: err.operationId,
      summary: err.summary,
      issues: err.issues,
      message: err.message,
      cause: err,
    });
  }
  if (err instanceof RuntimeEventualConsistencyTimeoutError) {
    return new EventualConsistencyTimeout({
      attempts: err.attempts,
      elapsedMs: err.elapsedMs,
      message: err.message,
      cause: err,
    });
  }
  const anyErr = err as { status?: unknown; body?: unknown; message?: unknown } | null | undefined;
  if (anyErr && typeof anyErr === 'object' && typeof anyErr.status === 'number') {
    return new HttpError({
      status: anyErr.status,
      body: anyErr.body,
      message: typeof anyErr.message === 'string' ? anyErr.message : `HTTP ${anyErr.status}`,
      cause: err,
    });
  }
  if (err instanceof Error) {
    return new CamundaGenericError({ message: err.message, cause: err });
  }
  return new CamundaGenericError({ message: String(err), cause: err });
}

// --- Paginated search -----------------------------------------------------------
//
// The Promise client attaches a `.paginate` helper to every `search*` operation
// (`installSearchPagination`), returning a lazy `AsyncIterable` `Paginator`. The
// Effect client keeps that helper but re-expresses it in Effect terms: pages and
// items become `Stream`s, and the eager drain becomes an `Effect`.
//
// The page-advance *algebra* is shared with the Promise engine — `nextPageRequest`
// (pure) decides cursor-vs-offset and end-of-results identically for both. Only the
// driver differs, and it has to: the Promise engine is an async generator advanced
// by `AbortSignal`, and bridging that into a `Stream` (`Stream.fromAsyncIterable`)
// pulls through an uninterruptible `Effect.tryPromise`, so a fiber blocked on an
// in-flight page could not be interrupted. Driving the loop with the Effect search
// call — which already cancels its `CancelablePromise` on interrupt — keeps the
// whole stream interruptible.

/** Options for the Effect client's `.paginate`. */
export interface EffectPaginateOptions<TData = unknown> {
  /**
   * Safety cap on pages fetched (default: unbounded). A non-positive value fetches
   * no pages at all — the cap is enforced *before* the first request.
   */
  readonly maxPages?: number;
  /** How to advance. `auto` prefers a cursor, falls back to offset. */
  readonly mode?: PaginationMode;
  /**
   * Eventual-consistency controls forwarded to the underlying search call. Defaults
   * to `{ waitUpToMs: 0 }`. Only the **first** page honours this window: once paging
   * is under way an empty page is end-of-results, not a not-yet-consistent read.
   */
  readonly consistency?: ConsistencyOptions<TData>;
}

/**
 * The Effect-flavoured counterpart of a {@link Paginator}: the same three views
 * (`pages` / `items` / `toArray`) over a multi-page search, as `Stream`s and an
 * `Effect` rather than async iterables and a `Promise`.
 *
 * Every view is lazy — a page is fetched only when pulled — and interruptible:
 * interrupting the fiber cancels the in-flight page request rather than leaving it
 * to settle unobserved.
 */
export interface EffectPaginator<TItem> {
  /** A `Stream` of whole pages, each fetched lazily as it is pulled. */
  pages(): Stream.Stream<SearchResponse<TItem>, DomainError>;
  /** A `Stream` of individual items, flattened across all pages. */
  items(): Stream.Stream<TItem, DomainError>;
  /** Eagerly drains every item into an array. Bounded result sets only. */
  toArray(): Effect.Effect<TItem[], DomainError>;
}

/** The Effect-returning search call a paginator drives. */
type EffectSearch = (
  body: SearchBody,
  consistencyArg: { consistency: ConsistencyOptions<unknown> }
) => Effect.Effect<SearchResponse<unknown>, DomainError>;

/** Build the Effect `.paginate` helper for one Effect-returning search operation. */
function effectifyPaginate(search: EffectSearch) {
  return (body: SearchBody, opts: EffectPaginateOptions = {}): EffectPaginator<unknown> => {
    const { consistency, maxPages = Number.POSITIVE_INFINITY, mode = 'auto' } = opts;

    const pagesFrom = (
      pageBody: SearchBody,
      remaining: number,
      isFirstPage: boolean
    ): Stream.Stream<SearchResponse<unknown>, DomainError> => {
      if (remaining <= 0) return Stream.empty;
      // Waiting on eventual consistency only makes sense for the initial query: once
      // paging forward, an empty page means end-of-results, not an inconsistent read,
      // so waiting (and its terminal timeout) must not apply to later fetches.
      const consistencyArg = {
        consistency: isFirstPage ? (consistency ?? { waitUpToMs: 0 }) : { waitUpToMs: 0 },
      } as { consistency: ConsistencyOptions<unknown> };

      return Stream.unwrap(
        search(pageBody, consistencyArg).pipe(
          Effect.map((response) => {
            const next = nextPageRequest(pageBody, response, mode);
            const head = Stream.make(response);
            return next === null
              ? head
              : Stream.concat(head, pagesFrom(next, remaining - 1, false));
          })
        )
      );
    };

    const pages = () => pagesFrom(body, maxPages, true);
    const items = () =>
      pages().pipe(
        Stream.map((response) => response.items),
        Stream.flattenIterable
      );

    return {
      pages,
      items,
      toArray: () => Stream.runCollect(items()).pipe(Effect.map((chunk) => [...chunk])),
    };
  };
}

// --- Client shape ---------------------------------------------------------------

/** Keys of `C` whose values are callable. */
export type FnKeys<C> = { [K in keyof C]: C[K] extends (...a: any) => any ? K : never }[keyof C];

/**
 * Helpers attached to a client *method* (not to the client), re-expressed in Effect
 * terms. Resolves to `unknown` — the identity of `&` — for a method that carries none.
 */
type EffectifyMethodHelpers<F> = F extends {
  paginate(body: infer B, opts?: SearchPaginateOptions<infer D>): Paginator<infer I>;
}
  ? { paginate(body: B, opts?: EffectPaginateOptions<D>): EffectPaginator<I> }
  : unknown;

/** Maps a single method to its Effect-returning form, keeping its attached helpers. */
type EffectifyMethod<F> = F extends (...a: infer A) => infer R
  ? ((...a: A) => Effect.Effect<Awaited<R>, DomainError, never>) & EffectifyMethodHelpers<F>
  : never;

/** Maps every method of `C` to an Effect-returning method, preserving non-fn members. */
export type Effectify<C> = {
  [K in FnKeys<C>]: EffectifyMethod<C[K]>;
} & { inner: C } & { [K in Exclude<keyof C, FnKeys<C>>]: C[K] };

/** The Effect-flavoured Camunda client. Every operation returns an `Effect`. */
export type CamundaEffectClient = Effectify<CamundaClient>;

// Runtime detection of promise-like (includes CancelablePromise).
function isPromiseLike<T>(v: unknown): v is Promise<T> {
  return !!v && typeof (v as { then?: unknown }).then === 'function';
}

/** Options for {@link createCamundaEffectClient}: the client options plus observability switches. */
export interface CamundaEffectOptions extends CamundaOptions {
  /**
   * Metrics, tracing and logging integration with Effect. Everything is on by default;
   * see {@link CamundaEffectObservabilityOptions}.
   */
  readonly observability?: CamundaEffectObservabilityOptions;
}

/**
 * Client methods that are NOT generated REST operations (configuration, workers,
 * file helpers, auth plumbing). Everything else on the client is an operation whose
 * last parameter is `OperationOptions`. Kept as a short hand-written list instead of
 * importing the ~48 KB operation metadata map; `tests/effect-observability.test.ts`
 * fails when a new non-operation method appears without being listed here.
 */
export const NON_OPERATION_METHODS: ReadonlySet<string> = new Set([
  'configure',
  'getWorkers',
  'stopAllWorkers',
  'openJobStream',
  'createJobWorker',
  'createThreadedJobWorker',
  'deployResourcesFromFiles',
  'searchVariablesAsDto',
  'getConfig',
  'getAuthHeaders',
  'forceAuthRefresh',
  'clearAuthCache',
  'onAuthHeaders',
  'logger',
  'getErrorMode',
  'emitSupportLogPreamble',
  'withCorrelation',
  'getBackpressureState',
]);

/** Whether `name` is a generated REST operation (and so accepts `OperationOptions`). */
function isOperation(name: string | symbol): name is string {
  return typeof name === 'string' && !name.startsWith('_') && !NON_OPERATION_METHODS.has(name);
}

/**
 * Merge headers into the `OperationOptions` slot of an operation's arguments. `fixed`
 * always wins; `soft` headers never displace one the caller already set (any case).
 */
function withHeaders(
  fn: (...a: any[]) => any,
  name: string,
  args: any[],
  fixed: Record<string, string>,
  soft: Record<string, string> = {}
): any[] {
  // Every generated operation method takes its `OperationOptions` as its last declared
  // parameter: `(arg, options)`, `(arg, consistencyManagement, options)`, or — for
  // no-input operations — `(arg?, options?)`, whose public signature is `(options?)`.
  const idx = fn.length - 1;
  if (idx < 0) return args;
  const out = args.slice();
  // A no-input operation called with its public shape `(options)`: the client reads
  // options from the second slot, so move them there before merging.
  if (isNoInputOperation(name) && idx === 1 && out.length <= 1) {
    out[1] = out[0];
    out[0] = undefined;
  }
  while (out.length < idx) out.push(undefined);
  const current = out[idx];
  const prev = current && typeof current === 'object' ? current : {};
  const headers: Record<string, string> = { ...(prev.headers ?? {}) };
  const present = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(soft)) if (!present.has(k.toLowerCase())) headers[k] = v;
  Object.assign(headers, fixed);
  out[idx] = { ...prev, headers };
  return out;
}

/**
 * Operations without input: public signature `(options?)`, implemented as
 * `(arg?, options?)`. Hand-written for the same bundle-size reason as
 * {@link NON_OPERATION_METHODS}; `tests/effect-observability.test.ts` fails when the
 * generated operations gain or lose a no-input operation without this list following.
 */
export const NO_INPUT_OPERATIONS: ReadonlySet<string> = new Set([
  'cancelClusterRebalance',
  'deleteRuntimeBackupState',
  'getAuthentication',
  'getClock',
  'getClusterExportingStatus',
  'getClusterRebalance',
  'getClusterStatus',
  'getClusterTopology',
  'getClusterUpgradeStatus',
  'getExportingStatus',
  'getLicense',
  'getRestoreStatus',
  'getRuntimeBackupState',
  'getStatus',
  'getSystemConfiguration',
  'getTopology',
  'resetClock',
  'resumeClusterExporting',
  'resumeExporting',
  'syncRuntimeBackupState',
]);

function isNoInputOperation(name: string): boolean {
  return NO_INPUT_OPERATIONS.has(name);
}

/**
 * Create an Effect-flavoured Camunda client.
 *
 * Every `CamundaClient` method becomes `(...args) => Effect.Effect<Awaited<R>,
 * DomainError, never>`. Failures are narrowed into the tagged {@link DomainError}
 * union so callers use `Effect.catchTag`/`catchTags`. The underlying throwing
 * client is reachable via the `.inner` escape hatch.
 *
 * Observability (see `options.observability`): every operation runs in an
 * `Effect.withSpan` span named `camunda.<operation>` whose context is sent as a W3C
 * `traceparent` header; HTTP attempts, retries, operation durations and backpressure
 * state are recorded as {@link CamundaMetrics}; and SDK log events go to Effect's
 * `Logger`.
 *
 * @description Camunda Effect Client. See the README and [this test](https://github.com/camunda/orchestration-cluster-api-js/blob/main/tests-integration/effect.test.ts) for example usage.
 */
export function createCamundaEffectClient(options?: CamundaEffectOptions): CamundaEffectClient {
  return buildEffectClient(options, Context.empty());
}

/**
 * Build an Effect client whose out-of-fiber SDK events (logs, HTTP retries) fall back to
 * `fallbackContext` (the services of the fiber providing a layer). Shared by {@link layer}
 * and `layerFromConfig()`. Internal: not re-exported from the `./effect` entry.
 * @internal
 */
export function buildEffectClient(
  options: CamundaEffectOptions | undefined,
  fallbackContext: Context.Context<never>
): CamundaEffectClient {
  const { observability, ...clientOptions } = options ?? {};
  const bridge = new ObservabilityBridge(observability);
  bridge.setFallbackContext(fallbackContext);
  const userTransport = clientOptions.log?.transport;
  const logsToEffect =
    observability?.logs === 'effect' || (observability?.logs === undefined && !userTransport);
  const effectTransport = logsToEffect ? bridge.logTransport() : undefined;
  const observed = bridge.metrics || bridge.tracing;
  /**
   * Put the bridge into a set of client options: chain its telemetry hooks before the
   * caller's, strip the correlation-only `traceparent` when propagation is off, and route
   * logs to Effect. Used at construction and again for every `configure()`, which
   * otherwise rebuilds the fetch pipeline without the hooks.
   */
  // The caller's telemetry options in force. A `configure()` that omits `telemetry` keeps
  // them (as the Promise client keeps its retry hook); without this, chaining the bridge
  // into that call would silently replace the caller's hooks with the bridge's alone.
  let userTelemetry = clientOptions.telemetry;
  const adapt = (opts: CamundaOptions, initial: boolean): CamundaOptions => {
    const out: CamundaOptions = { ...opts };
    if (observed) {
      const telemetry = opts.telemetry ?? userTelemetry;
      out.telemetry = { ...telemetry, hooks: bridge.hooks(telemetry?.hooks) };
    }
    // Strip the SDK-internal operation-key header before the request is sent. Applied at
    // construction and when `configure()` brings a new `fetch`; without one, `configure()`
    // reuses the already-wrapped base fetch.
    if (observed && (initial || opts.fetch)) out.fetch = bridge.stripFetch(opts.fetch);
    const transport = opts.log?.transport;
    const toEffect = initial
      ? logsToEffect
      : observability?.logs === 'effect' && transport !== undefined;
    if (toEffect && effectTransport) {
      out.log = {
        ...opts.log,
        transport: transport
          ? (e) => {
              effectTransport(e);
              transport(e);
            }
          : effectTransport,
      };
    }
    return out;
  };
  const sdkOptions = adapt(clientOptions, true);
  const base = createCamundaClient(sdkOptions);
  const cache = new Map<string | symbol, unknown>();

  /** The raw call → Effect, honouring interruption (cancels the CancelablePromise). */
  function invoke(fn: (...a: any[]) => any, args: any[]) {
    return Effect.suspend(() => {
      // The generated client can throw *synchronously* (e.g. an eventual
      // endpoint invoked without `consistencyManagement`). Map those to the
      // tagged error channel too, rather than letting them escape as a defect.
      let r: unknown;
      try {
        r = fn.apply(base, args);
      } catch (e) {
        return Effect.fail(toDomainError(e));
      }
      if (!isPromiseLike(r)) return Effect.succeed(r);
      const promise = r;
      return Effect.callback<any, DomainError>((resume) => {
        promise.then(
          (a: unknown) => resume(Effect.succeed(a)),
          (e: unknown) => resume(Effect.fail(toDomainError(e)))
        );
        // Honour Effect interruption: if the fiber is interrupted (e.g. by
        // `withTimeout` or a parent), cancel the underlying `CancelablePromise`
        // so the in-flight HTTP request is aborted instead of leaking.
        const cancel = (r as { cancel?: () => void }).cancel;
        return typeof cancel === 'function' ? Effect.sync(() => cancel.call(r)) : undefined;
      });
    });
  }

  const sampleBackpressure = Effect.suspend(() => {
    const state = (base as { getBackpressureState?: () => unknown }).getBackpressureState?.();
    return state ? recordBackpressureState(state as BackpressureStateLike) : Effect.void;
  }).pipe(Effect.ignore);

  function wrap(fn: (...a: any[]) => any, name: string | symbol) {
    const operation = isOperation(name) ? name : undefined;

    /**
     * Run the call registered with the bridge, so HTTP events find this operation's
     * services (and span). Correlation uses an SDK-internal header that never reaches the
     * wire; the span's `traceparent` is sent only when propagating (a caller-set one is
     * otherwise left untouched).
     */
    const correlated = (args: any[], span: Tracer.Span | undefined) =>
      Effect.gen(function* () {
        const context = (yield* Effect.context<never>()) as Context.Context<never>;
        const { key, untrack } = bridge.track(context, span);
        const traceparent = span && bridge.propagate ? toTraceparent(span) : undefined;
        return yield* invoke(
          fn,
          withHeaders(
            fn,
            operation as string,
            args,
            traceparent
              ? { [OPERATION_KEY_HEADER]: key, traceparent }
              : { [OPERATION_KEY_HEADER]: key }
          )
        ).pipe(Effect.ensuring(Effect.sync(untrack)));
      });

    const traced = (args: any[]) => {
      if (!operation) return invoke(fn, args);
      if (!observed) return invoke(fn, withHeaders(fn, operation, args, {}));
      if (!bridge.tracing) return correlated(args, undefined);
      return Effect.withSpan(
        Effect.gen(function* () {
          const span = yield* Effect.currentSpan.pipe(Effect.option);
          const current = span._tag === 'Some' ? span.value : undefined;
          return yield* correlated(args, current).pipe(
            Effect.tapError((e) =>
              Effect.sync(() => {
                if (!current) return;
                current.attribute('error.type', e._tag);
                if (e._tag === 'HttpError' && e.status !== undefined)
                  current.attribute('http.response.status_code', e.status);
              })
            )
          );
        }),
        `camunda.${operation}`,
        { kind: 'client', attributes: { 'camunda.operation': operation } }
      );
    };

    const wrapped = (...args: any[]) => {
      if (!operation || !bridge.metrics) return traced(args);
      return Effect.gen(function* () {
        const start = yield* Clock.currentTimeMillis;
        const exit = yield* Effect.exit(traced(args));
        const end = yield* Clock.currentTimeMillis;
        yield* Metric.update(
          Metric.withAttributes(CamundaMetrics.operationDuration, {
            operation,
            outcome: Exit.isSuccess(exit) ? 'success' : 'failure',
          }),
          end - start
        );
        yield* sampleBackpressure;
        return yield* exit;
      });
    };

    // A fresh arrow carries none of the own properties the runtime attaches to the
    // original method. Re-attach the ones the client installs, adapted to Effect —
    // otherwise the Effect client silently loses part of the Promise client's API
    // (`.paginate` on all ~48 `search*` operations). Guarded by
    // `tests/effect-client-surface.test.ts`, which fails if a new method-attached
    // helper appears here without being adapted.
    //
    // The Effect paginator drives `wrapped` (this very Effect search call), not the
    // Promise `.paginate`; the presence of `.paginate` on the original is what marks
    // this method as a paginated search operation.
    if (typeof (fn as { paginate?: unknown }).paginate === 'function') {
      (wrapped as { paginate?: unknown }).paginate = effectifyPaginate(
        wrapped as unknown as EffectSearch
      );
    }

    return wrapped;
  }

  const settings: ObservabilitySettings = {
    metrics: bridge.metrics,
    tracing: bridge.tracing,
    propagate: bridge.propagate,
  };
  const handler: ProxyHandler<any> = {
    get(_t, prop: string | symbol) {
      if (prop === 'inner') return base;
      if (prop === OBSERVABILITY_SETTINGS) return settings;
      if (cache.has(prop)) return cache.get(prop);
      let value = (base as any)[prop];
      if (prop === 'configure' && typeof value === 'function') {
        const configure = value;
        // `configure()` rebuilds the fetch pipeline from its argument; keep the bridge in it.
        value = function (this: unknown, next?: CamundaOptions) {
          const result = configure.call(base, adapt(next ?? {}, false));
          if (next?.telemetry) userTelemetry = next.telemetry;
          return result;
        };
      }
      if (typeof value === 'function') {
        const w = wrap(value, prop);
        cache.set(prop, w);
        return w;
      }
      cache.set(prop, value);
      return value;
    },
  };

  return new Proxy({}, handler) as CamundaEffectClient;
}

// --- Combinators (Effect-native) ------------------------------------------------

/**
 * Human-readable rendering of a `Duration.Input` for error messages. `String()`
 * degrades to `[object Object]` for non-string inputs (millis-numbers, `Duration`
 * values, `[seconds, nanos]` tuples); this normalises them via `Duration.format`.
 */
function formatDuration(d: Duration.Input): string {
  // Only used to build error messages. `fromInputUnsafe` throws on a malformed
  // (but statically typed) Duration.Input, so guard it — a formatting failure
  // must never turn a typed timeout failure into an unexpected defect.
  try {
    return Duration.format(Duration.fromInputUnsafe(d));
  } catch {
    return String(d);
  }
}

/**
 * Retry an effect with exponential backoff (+ jitter), capped attempts, and an
 * optional predicate over the error.
 */
export function retryWithBackoff<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  opts: {
    max: number;
    baseDelay?: Duration.Input;
    while?: (e: E) => boolean;
  }
): Effect.Effect<A, E, R> {
  const backoff = Schedule.exponential(opts.baseDelay ?? '100 millis').pipe(Schedule.jittered);
  // `times: n` caps at n retries after the initial attempt → n+1 total attempts.
  // (v4 dropped `Schedule.intersect`; the retry options object composes the
  // exponential-backoff schedule with the attempt cap and the error predicate.)
  return Effect.retry(effect, {
    schedule: backoff,
    times: Math.max(0, opts.max - 1),
    while: opts.while,
  });
}

/**
 * Fail an effect with a real interruption if it does not settle within `duration`
 * (true interruption, not a best-effort `Promise.race`).
 */
export function withTimeout<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  duration: Duration.Input,
  onTimeout?: () => E | EventualConsistencyTimeout
): Effect.Effect<A, E | EventualConsistencyTimeout, R> {
  return Effect.timeoutOrElse(effect, {
    duration,
    orElse: () =>
      Effect.fail(
        onTimeout
          ? onTimeout()
          : new EventualConsistencyTimeout({
              message: `Timed out after ${formatDuration(duration)}`,
            })
      ),
  });
}

/**
 * Poll `effect` on the Effect `Clock` until `predicate` holds, timing out to
 * {@link EventualConsistencyTimeout} once `waitUpTo` elapses. Because it uses the
 * Effect `Clock` (not `Date.now`/`setTimeout`), `TestClock.adjust` advances it
 * deterministically in tests — no real-clock burn.
 */
export function eventually<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  predicate: (a: A) => boolean,
  opts: {
    waitUpTo: Duration.Input;
    interval?: Duration.Input;
  }
): Effect.Effect<A, E | EventualConsistencyTimeout, R> {
  const interval = opts.interval ?? '500 millis';
  // Poll on the Effect `Clock` (Effect.sleep), returning the value A once the
  // predicate holds. Kept as an Effect-valued loop (not `Effect.repeat` with a
  // schedule, whose success channel is the schedule output, not A).
  const poll: Effect.Effect<A, E, R> = Effect.suspend(() =>
    effect.pipe(
      Effect.flatMap((a) =>
        predicate(a) ? Effect.succeed(a) : Effect.sleep(interval).pipe(Effect.andThen(poll))
      )
    )
  );
  return withTimeout(
    poll,
    opts.waitUpTo,
    () =>
      new EventualConsistencyTimeout({
        message: `Eventual consistency timeout after ${formatDuration(opts.waitUpTo)}`,
      })
  );
}

// --- Dependency injection -------------------------------------------------------

/**
 * `Context` service key for the Effect Camunda client. Compose worker/orchestration
 * code against this tag and provide {@link layer} (or a test double) via `Layer`.
 */
export class CamundaEffect extends Context.Service<CamundaEffect, CamundaEffectClient>()(
  'CamundaEffect'
) {}

/**
 * A `Layer` that constructs a {@link CamundaEffectClient} and provides it as the
 * {@link CamundaEffect} service. Swap in a test double by providing a different
 * `Layer` for the same tag.
 */
export function layer(options?: CamundaEffectOptions): Layer.Layer<CamundaEffect> {
  // Capture the services of the fiber building the layer (its `MetricRegistry`,
  // `Logger`, …) so out-of-fiber SDK events — logs, HTTP retries — land in the same
  // pipeline as the program that provides this layer.
  return Layer.effect(
    CamundaEffect,
    Effect.map(Effect.context<never>(), (context) => buildEffectClient(options, context))
  );
}

/**
 * Record the client's current backpressure state into the
 * {@link CamundaMetrics} backpressure gauges. The client already samples after every
 * operation; repeat this on a `Schedule` (e.g. `Effect.repeat(sampleBackpressure(c),
 * Schedule.spaced('1 second'))`) to keep the gauges live while the client is idle.
 */
export function sampleBackpressure(client: CamundaEffectClient): Effect.Effect<void> {
  return Effect.suspend(() => recordBackpressureState(client.inner.getBackpressureState()));
}
