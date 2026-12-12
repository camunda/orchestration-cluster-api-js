import { Effect, Fiber, Layer, Logger, Metric, Tracer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import {
  CamundaEffect,
  type CamundaEffectClient,
  type CamundaEffectOptions,
  createCamundaEffectClient,
  layer,
  NO_INPUT_OPERATIONS,
  NON_OPERATION_METHODS,
} from '../src/effect';
import { CamundaMetrics, toTraceparent } from '../src/effect-observability';
import { type Job, RetryableJobError, runWorkerLoop, TerminalJobError } from '../src/effect-worker';
import { operations } from '../src/gen/operationMetadata.gen';
import * as Ops from '../src/gen/operations.gen';
import { createCamundaClient } from '../src/index';
import {
  type TelemetryHttpStartEvent,
  type TelemetryRetryEvent,
  wrapFetch,
} from '../src/runtime/telemetry';

// Issue #470: Metrics and Tracing on the /effect surface. The runtime stays Effect-free;
// the /effect adapters consume framework-neutral instrumentation (TelemetryHooks,
// getBackpressureState, log transport, OperationOptions.headers).

const BASE_CONFIG = {
  CAMUNDA_REST_ADDRESS: 'https://api.test',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
  CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
} as const;

function headerOf(input: RequestInfo | URL, init: RequestInit | undefined, name: string) {
  if (typeof Request !== 'undefined' && input instanceof Request) return input.headers.get(name);
  return new Headers(init?.headers).get(name);
}

/** A fetch answering every request with `status`, recording each request's traceparent. */
function recordingFetch(statuses: number[] = [200]) {
  const seen: Array<{ url: string; traceparent: string | null }> = [];
  let i = 0;
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push({ url, traceparent: headerOf(input, init, 'traceparent') });
    const status = statuses[Math.min(i++, statuses.length - 1)];
    return new Response(status === 204 ? null : JSON.stringify({}), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, seen };
}

function effectClient(fetchImpl: unknown, extra: Partial<CamundaEffectOptions> = {}) {
  return createCamundaEffectClient({
    fetch: fetchImpl as typeof fetch,
    config: { ...BASE_CONFIG, ...(extra.config ?? {}) } as any,
    ...extra,
  });
}

/** Plausible arguments for any operation: input `{}`, then the eventual-consistency arg. */
function argsFor(fn: (...a: any[]) => unknown): unknown[] {
  const args: unknown[] = [{}, { consistency: { waitUpToMs: 0 } }];
  return args.slice(0, Math.max(0, fn.length - 1));
}

describe('Effect tracing: W3C traceparent propagation', () => {
  it('classifies every client method as a REST operation or a listed non-operation', () => {
    const inner = createCamundaEffectClient({ config: BASE_CONFIG as any }).inner;
    const methods = new Set<string>();
    for (
      let p = Object.getPrototypeOf(inner);
      p && p !== Object.prototype;
      p = Object.getPrototypeOf(p)
    )
      for (const n of Object.getOwnPropertyNames(p))
        if (n !== 'constructor' && !n.startsWith('_') && typeof (inner as any)[n] === 'function')
          methods.add(n);
    const unclassified = [...methods].filter(
      (n) => !(n in operations) && !NON_OPERATION_METHODS.has(n)
    );
    const misclassified = [...NON_OPERATION_METHODS].filter(
      (n) => n in operations || !methods.has(n)
    );
    expect({ unclassified, misclassified }).toEqual({ unclassified: [], misclassified: [] });
  });

  it('every generated operation sends the traceparent of its own span, inside the caller trace', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const client = effectClient(fetchImpl);
    const inner = client.inner as unknown as Record<string, (...a: any[]) => unknown>;
    const names = Object.keys(operations).filter((n) => typeof inner[n] === 'function');
    expect(names.length).toBeGreaterThan(100);

    const missing: string[] = [];
    let sent = 0;
    for (const name of names) {
      const before = seen.length;
      const op = (
        client as unknown as Record<string, (...a: any[]) => Effect.Effect<unknown, unknown>>
      )[name];
      const rootTrace = await Effect.runPromise(
        Effect.gen(function* () {
          const root = yield* Effect.currentSpan;
          yield* Effect.exit(op(...argsFor(inner[name])));
          return root.traceId;
        }).pipe(Effect.withSpan('test-root'))
      );
      const requests = seen.slice(before);
      if (requests.length === 0) continue; // failed before sending (e.g. multipart input)
      sent++;
      for (const r of requests) {
        const parts = r.traceparent?.split('-') ?? [];
        if (parts.length !== 4 || parts[1] !== rootTrace) missing.push(`${name}: ${r.traceparent}`);
      }
    }
    expect(missing).toEqual([]);
    // The class check must actually exercise the operation shapes (plain, eventual, no-input).
    expect(sent).toBeGreaterThan(100);
  }, 120_000);

  it('merges with caller-supplied operation options instead of replacing them', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const custom: Array<string | null> = [];
    const client = effectClient(async (input: RequestInfo | URL, init?: RequestInit) => {
      custom.push(headerOf(input, init, 'x-custom'));
      return fetchImpl(input, init);
    });
    await Effect.runPromise(client.getTopology({ headers: { 'x-custom': '1' }, retry: false }));
    expect(seen).toHaveLength(1);
    expect(custom).toEqual(['1']);
    expect(seen[0].traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
  });

  it('can be switched off', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const client = effectClient(fetchImpl, { observability: { propagateTraceContext: false } });
    await Effect.runPromise(client.getTopology());
    expect(seen[0].traceparent).toBeNull();
  });

  it('wraps each operation in a client span with HTTP attempt events', async () => {
    const { fetchImpl } = recordingFetch([429, 200]);
    const client = effectClient(fetchImpl);
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    await Effect.runPromise(client.getTopology().pipe(Effect.withTracer(tracer)));
    const span = spans.find((s) => s.name === 'camunda.getTopology') as any;
    expect(span).toBeDefined();
    expect(span.kind).toBe('client');
    expect(span.attributes.get('camunda.operation')).toBe('getTopology');
    expect(span.attributes.get('http.response.status_code')).toBe(200);
    const events = (span.events as Array<[string, bigint, Record<string, unknown>]>).map((e) => [
      e[0],
      e[2]['http.response.status_code'],
    ]);
    expect(events).toEqual([
      ['http.start', undefined],
      ['http.end', 429],
      ['http.start', undefined],
      ['http.end', 200],
    ]);
  });

  it('toTraceparent rejects ids that are not W3C ids', () => {
    expect(toTraceparent({ traceId: 'abc', spanId: 'def', sampled: true })).toBeUndefined();
    expect(
      toTraceparent({ traceId: '0'.repeat(32), spanId: '1'.repeat(16), sampled: true })
    ).toBeUndefined();
    expect(toTraceparent({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: false })).toBe(
      `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`
    );
  });
});

describe('Effect metrics', () => {
  it('records HTTP attempts by status class, retries, operation duration and backpressure', async () => {
    const { fetchImpl } = recordingFetch([429, 200]);
    const program = Effect.gen(function* () {
      const camunda = yield* CamundaEffect;
      yield* camunda.getTopology();
      const attempts = (status_class: string) =>
        Metric.value(
          Metric.withAttributes(CamundaMetrics.httpRequests, { method: 'GET', status_class })
        );
      return {
        ok: (yield* attempts('2xx')).count,
        unavailable: (yield* attempts('4xx')).count,
        retries: (yield* Metric.value(
          Metric.withAttributes(CamundaMetrics.httpRetries, {
            operation: 'getTopology',
            reason: 'http-429',
          })
        )).count,
        operations: (yield* Metric.value(
          Metric.withAttributes(CamundaMetrics.operationDuration, {
            operation: 'getTopology',
            outcome: 'success',
          })
        )).count,
        waiters: (yield* Metric.value(CamundaMetrics.backpressureWaiters)).value,
        severity: (yield* Metric.value(CamundaMetrics.backpressureSeverity)).value,
      };
    }).pipe(
      Effect.provide(layer({ fetch: fetchImpl as typeof fetch, config: BASE_CONFIG as any })),
      // A private registry: the layer captures it, so out-of-fiber events land here too.
      Effect.provideService(Metric.MetricRegistry, new Map())
    );
    const r = await Effect.runPromise(program);
    expect(r.ok).toBe(1);
    expect(r.unavailable).toBe(1);
    expect(r.retries).toBe(1);
    expect(r.operations).toBe(1);
    expect(r.waiters).toBe(0);
    expect(r.severity).toBeGreaterThanOrEqual(0);
  });

  it('records no metrics when switched off', async () => {
    const { fetchImpl } = recordingFetch([200]);
    const program = Effect.gen(function* () {
      const client = effectClient(fetchImpl, { observability: { metrics: false } });
      yield* client.getTopology();
      return yield* Metric.snapshot;
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));
    const snapshot = await Effect.runPromise(program);
    expect(snapshot.filter((m) => m.id.startsWith('camunda_'))).toEqual([]);
  });
});

describe('Effect logging bridge', () => {
  it('routes SDK log events into the Effect Logger of the layer', async () => {
    const lines: Array<{ level: string; message: unknown }> = [];
    const capture = Logger.make((o) => {
      lines.push({ level: o.logLevel, message: o.message });
    });
    const program = Effect.gen(function* () {
      const camunda = yield* CamundaEffect;
      (camunda.inner as any)._log.warn('bridge-check');
    }).pipe(
      Effect.provide(layer({ config: BASE_CONFIG as any, log: { level: 'warn' } })),
      Effect.provide(Logger.layer([capture]))
    );
    await Effect.runPromise(program);
    const hit = lines.find((l) => JSON.stringify(l.message).includes('bridge-check'));
    expect(hit?.level).toBe('Warn');
  });

  it('leaves a caller-supplied log transport in charge', async () => {
    const events: unknown[] = [];
    const client = createCamundaEffectClient({
      config: BASE_CONFIG as any,
      log: { level: 'warn', transport: (e) => events.push(e) },
    });
    (client.inner as any)._log.warn('mine');
    expect(events).toHaveLength(1);
  });
});

const job = (key: string): Job =>
  ({
    jobKey: key,
    type: 'metrics-job',
    retries: 3,
    jobLeaseToken: null,
    variables: {},
    customHeaders: {},
    processInstanceKey: '10',
    elementId: 'task',
  }) as unknown as Job;

describe('Effect worker metrics', () => {
  it('counts activations and every acknowledgement outcome by job type', async () => {
    let polled = false;
    const client = {
      activateJobs: () =>
        Effect.sync(() => {
          if (polled) return { jobs: [] };
          polled = true;
          return { jobs: [job('1'), job('2'), job('3'), job('4')] };
        }),
      completeJob: () => Effect.void,
      failJob: () => Effect.void,
      throwJobError: () => Effect.void,
    } as unknown as CamundaEffectClient;

    const handler = (j: Job) => {
      switch (j.jobKey as unknown as string) {
        case '1':
          return Effect.succeed({ ok: true });
        case '2':
          return Effect.fail(new RetryableJobError({ message: 'later' }));
        case '3':
          return Effect.fail(new TerminalJobError({ code: 'X', message: 'no' }));
        default:
          return Effect.die(new Error('bug'));
      }
    };

    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop({ type: 'metrics-job', concurrency: 1, handler })
      );
      yield* TestClock.adjust('1 milli');
      yield* Effect.yieldNow;
      const count = (m: Metric.Counter<number>) =>
        Metric.value(Metric.withAttributes(m, { job_type: 'metrics-job' })).pipe(
          Effect.map((s) => s.count)
        );
      const result = {
        activated: yield* count(CamundaMetrics.jobsActivated),
        completed: yield* count(CamundaMetrics.jobsCompleted),
        failed: yield* count(CamundaMetrics.jobsFailed),
        terminal: yield* count(CamundaMetrics.jobsTerminal),
        defect: yield* count(CamundaMetrics.jobsDefect),
        handled: (yield* Metric.value(
          Metric.withAttributes(CamundaMetrics.jobHandlerDuration, { job_type: 'metrics-job' })
        )).count,
      };
      yield* Fiber.interrupt(fiber);
      return result;
    }).pipe(
      Effect.provide(Layer.succeed(CamundaEffect, client)),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
      Effect.provideService(Metric.MetricRegistry, new Map())
    );
    const r = await Effect.runPromise(program);
    expect(r).toEqual({
      activated: 4,
      completed: 1,
      failed: 1,
      terminal: 1,
      defect: 1,
      handled: 4,
    });
  });
});

describe('framework-neutral runtime instrumentation', () => {
  it('reports HTTP retries to telemetry.hooks.retry with domain "http"', async () => {
    const { fetchImpl } = recordingFetch([429, 429, 200]);
    const retries: TelemetryRetryEvent[] = [];
    const client = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: BASE_CONFIG as any,
      telemetry: { hooks: { retry: (e) => retries.push(e) } },
    });
    await client.getTopology();
    expect(retries.every((r) => r.reason.length > 0)).toBe(true);
    expect(retries.map((r) => [r.domain, r.operationId, r.attempt])).toEqual([
      ['http', 'getTopology', 1],
      ['http', 'getTopology', 2],
    ]);
  });

  it('sends OperationOptions.headers on the wire and exposes traceparent on HTTP events', async () => {
    const { fetchImpl, seen } = recordingFetch([200]);
    const tps: Array<string | undefined> = [];
    const client = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: BASE_CONFIG as any,
      telemetry: { hooks: { afterResponse: (e) => tps.push(e.traceparent) } },
    });
    const tp = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    await client.completeJob({ jobKey: '1' } as any, { headers: { traceparent: tp } });
    expect(seen[0].traceparent).toBe(tp);
    expect(tps).toEqual([tp]);
  });
});

// Review round 2 (PR 936): local observability must not depend on wire propagation,
// attempt ordinals, search arity, configure(), and the worker metrics opt-out.
describe('Effect observability invariants', () => {
  function recordingTracer() {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    return { spans, tracer };
  }
  const eventsOf = (span: any) =>
    (span.events as Array<[string, bigint, Record<string, unknown>]>).map((e) => [
      e[0],
      e[2]['http.request.attempt'],
      e[2]['http.response.status_code'],
    ]);

  it('keeps HTTP span events and caller-registry metrics when propagation is off, without sending traceparent', async () => {
    const { fetchImpl, seen } = recordingFetch([200]);
    const { spans, tracer } = recordingTracer();
    const registry = new Map();
    const client = effectClient(fetchImpl, { observability: { propagateTraceContext: false } });
    await Effect.runPromise(
      client
        .getTopology()
        .pipe(Effect.withTracer(tracer), Effect.provideService(Metric.MetricRegistry, registry))
    );
    expect(seen[0].traceparent).toBeNull();
    const span = spans.find((s) => s.name === 'camunda.getTopology') as any;
    expect(span.attributes.get('http.response.status_code')).toBe(200);
    expect(eventsOf(span)).toEqual([
      ['http.start', 1, undefined],
      ['http.end', 1, 200],
    ]);
    const ok = await Effect.runPromise(
      Metric.value(
        Metric.withAttributes(CamundaMetrics.httpRequests, { method: 'GET', status_class: '2xx' })
      ).pipe(Effect.provideService(Metric.MetricRegistry, registry))
    );
    expect(ok.count).toBe(1);
  });

  it('passes a caller-supplied traceparent through when propagation is off', async () => {
    const { fetchImpl, seen } = recordingFetch([200]);
    const client = effectClient(fetchImpl, { observability: { propagateTraceContext: false } });
    const mine = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    // No-input operations read OperationOptions from the second slot at runtime.
    await Effect.runPromise(
      (client.getTopology as any)(undefined, { headers: { traceparent: mine } })
    );
    expect(seen[0].traceparent).toBe(mine);
  });

  it('reports the real retry ordinal on every HTTP event and the attempts attribute', async () => {
    const { fetchImpl } = recordingFetch([429, 429, 200]);
    const { spans, tracer } = recordingTracer();
    const client = effectClient(fetchImpl);
    await Effect.runPromise(client.getTopology().pipe(Effect.withTracer(tracer)));
    const span = spans.find((s) => s.name === 'camunda.getTopology') as any;
    expect(eventsOf(span)).toEqual([
      ['http.start', 1, undefined],
      ['http.end', 1, 429],
      ['http.start', 2, undefined],
      ['http.end', 2, 429],
      ['http.start', 3, undefined],
      ['http.end', 3, 200],
    ]);
    expect(span.attributes.get('camunda.http.attempts')).toBe(3);
  });

  it('every client method keeps the arity of its prototype method (traceparent slot)', () => {
    const inner = createCamundaClient({ config: BASE_CONFIG as any }) as any;
    const wrong: string[] = [];
    for (
      let p = Object.getPrototypeOf(inner);
      p && p !== Object.prototype;
      p = Object.getPrototypeOf(p)
    )
      for (const n of Object.getOwnPropertyNames(p)) {
        const own = Object.getOwnPropertyDescriptor(inner, n)?.value;
        if (typeof own === 'function' && typeof p[n] === 'function' && own.length !== p[n].length)
          wrong.push(`${n}: ${own.length} != ${p[n].length}`);
      }
    expect(wrong).toEqual([]);
  });

  it('every paginated search (call and .paginate) sends its span traceparent', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const client = effectClient(fetchImpl) as any;
    const names = Object.keys(operations).filter(
      (n) => typeof client.inner[n]?.paginate === 'function'
    );
    expect(names.length).toBeGreaterThan(10);
    const missing: string[] = [];
    for (const name of names) {
      for (const run of [
        () => client[name]({}, { consistency: { waitUpToMs: 0 } }),
        () => client[name].paginate({}).toArray(),
      ]) {
        const before = seen.length;
        const eff = run();
        if (!Effect.isEffect(eff)) continue;
        await Effect.runPromise(Effect.exit(eff as Effect.Effect<unknown, unknown>));
        for (const r of seen.slice(before)) if (!r.traceparent) missing.push(`${name}: ${r.url}`);
      }
    }
    // Both shapes must actually reach the wire for the check to mean anything.
    expect(seen.length).toBeGreaterThanOrEqual(names.length * 2);
    expect(missing).toEqual([]);
  }, 120_000);

  it('keeps HTTP span events after client.configure()', async () => {
    const { fetchImpl } = recordingFetch([200]);
    const { spans, tracer } = recordingTracer();
    const client = effectClient(fetchImpl);
    await Effect.runPromise(
      (client.configure as any)({ config: { ...BASE_CONFIG, CAMUNDA_SDK_LOG_LEVEL: 'error' } })
    );
    await Effect.runPromise(client.getTopology().pipe(Effect.withTracer(tracer)));
    const span = spans.find((s) => s.name === 'camunda.getTopology') as any;
    expect(eventsOf(span)).toEqual([
      ['http.start', 1, undefined],
      ['http.end', 1, 200],
    ]);
  });

  it('records no worker job metrics when the client has metrics switched off', async () => {
    const { fetchImpl } = recordingFetch([200]);
    const real = effectClient(fetchImpl, { observability: { metrics: false } }) as any;
    let polled = false;
    const client = new Proxy(real, {
      get(t, p) {
        if (p === 'activateJobs')
          return () =>
            Effect.sync(() => {
              if (polled) return { jobs: [] };
              polled = true;
              return { jobs: [job('1'), job('2')] };
            });
        if (p === 'completeJob' || p === 'failJob') return () => Effect.void;
        return t[p];
      },
    }) as CamundaEffectClient;
    const handler = (j: Job) =>
      (j.jobKey as unknown as string) === '1'
        ? Effect.succeed({ ok: true })
        : Effect.fail(new RetryableJobError({ message: 'later' }));
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop({ type: 'quiet-job', concurrency: 1, handler })
      );
      yield* TestClock.adjust('1 milli');
      yield* Effect.yieldNow;
      const snap = yield* Metric.snapshot;
      yield* Fiber.interrupt(fiber);
      return snap;
    }).pipe(
      Effect.provide(Layer.succeed(CamundaEffect, client)),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
      Effect.provideService(Metric.MetricRegistry, new Map())
    );
    const snap = await Effect.runPromise(program);
    expect(snap.filter((m) => m.id.startsWith('camunda_'))).toEqual([]);
  });
});

describe('Effect observability: opt-outs, caller headers and correlation', () => {
  function recordingTracer() {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    return { spans, tracer };
  }
  /** A fetch recording every header of every request. */
  function headersFetch() {
    const seen: Headers[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(
        input instanceof Request && init?.headers === undefined
          ? new Headers(input.headers)
          : new Headers(init?.headers)
      );
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { fetchImpl, seen };
  }
  const noInputOps = Object.keys(operations).filter(
    (n) => typeof (Ops as any)[n] === 'function' && (Ops as any)[n].length === 2
  );

  it('NO_INPUT_OPERATIONS lists exactly the generated no-input operations', () => {
    expect([...NO_INPUT_OPERATIONS].sort()).toEqual([...noInputOps].sort());
  });

  it('every no-input operation sends caller headers passed in its public (options) shape', async () => {
    expect(noInputOps.length).toBeGreaterThan(5);
    for (const observability of [{}, { metrics: false, tracing: false }]) {
      const { fetchImpl, seen } = headersFetch();
      const client = effectClient(fetchImpl, { observability }) as any;
      const missing: string[] = [];
      for (const name of noInputOps) {
        const before = seen.length;
        await Effect.runPromise(
          Effect.exit(client[name]({ headers: { 'x-custom': name }, retry: false }))
        );
        const sent = seen.slice(before);
        if (sent.length === 0 || sent.some((h) => h.get('x-custom') !== name)) missing.push(name);
      }
      expect(missing).toEqual([]);
    }
  }, 60_000);

  it('never sends the internal operation-key header on the wire', async () => {
    for (const observability of [
      {},
      { tracing: false },
      { propagateTraceContext: false },
      { metrics: false },
    ]) {
      const { fetchImpl, seen } = headersFetch();
      const client = effectClient(fetchImpl, { observability });
      await Effect.runPromise(client.getTopology());
      await Effect.runPromise((client.configure as any)({ fetch: fetchImpl, config: BASE_CONFIG }));
      await Effect.runPromise(client.getTopology());
      expect(seen).toHaveLength(2);
      for (const h of seen) expect(h.has('x-camunda-sdk-operation-key')).toBe(false);
    }
  });

  it('routes HTTP metrics to the caller registry with tracing off', async () => {
    const { fetchImpl, seen } = headersFetch();
    const registry = new Map();
    const client = effectClient(fetchImpl, { observability: { tracing: false } });
    await Effect.runPromise(
      client.getTopology().pipe(Effect.provideService(Metric.MetricRegistry, registry))
    );
    expect(seen[0].get('traceparent')).toBeNull();
    const ok = await Effect.runPromise(
      Metric.value(
        Metric.withAttributes(CamundaMetrics.httpRequests, { method: 'GET', status_class: '2xx' })
      ).pipe(Effect.provideService(Metric.MetricRegistry, registry))
    );
    expect(ok.count).toBe(1);
  });

  it('keeps span events and caller-registry metrics for a caller traceparent without propagation', async () => {
    const { fetchImpl, seen } = headersFetch();
    const { spans, tracer } = recordingTracer();
    const registry = new Map();
    const mine = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    const client = effectClient(fetchImpl, { observability: { propagateTraceContext: false } });
    await Effect.runPromise(
      client
        .getTopology({ headers: { traceparent: mine } })
        .pipe(Effect.withTracer(tracer), Effect.provideService(Metric.MetricRegistry, registry))
    );
    expect(seen[0].get('traceparent')).toBe(mine);
    const span = spans.find((s) => s.name === 'camunda.getTopology') as any;
    expect(span.attributes.get('http.response.status_code')).toBe(200);
    expect(span.events.map((e: any) => e[0])).toEqual(['http.start', 'http.end']);
    const ok = await Effect.runPromise(
      Metric.value(
        Metric.withAttributes(CamundaMetrics.httpRequests, { method: 'GET', status_class: '2xx' })
      ).pipe(Effect.provideService(Metric.MetricRegistry, registry))
    );
    expect(ok.count).toBe(1);
  });

  it('creates per-job worker spans only when the client has tracing on', async () => {
    for (const tracing of [true, false]) {
      const { spans, tracer } = recordingTracer();
      const real = effectClient(recordingFetch().fetchImpl, { observability: { tracing } }) as any;
      let polled = false;
      const client = new Proxy(real, {
        get(t, p) {
          if (p === 'activateJobs')
            return () =>
              Effect.sync(() => {
                if (polled) return { jobs: [] };
                polled = true;
                return { jobs: [job('1')] };
              });
          if (p === 'completeJob') return () => Effect.void;
          return t[p];
        },
      }) as CamundaEffectClient;
      const program = Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runWorkerLoop({ type: 'span-job', concurrency: 1, handler: () => Effect.succeed({}) })
        );
        yield* TestClock.adjust('1 milli');
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(Layer.succeed(CamundaEffect, client)),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
        Effect.withTracer(tracer)
      );
      await Effect.runPromise(program);
      const jobSpans = spans.filter((s) => s.name === 'camunda.job span-job');
      expect(jobSpans.length > 0).toBe(tracing);
    }
  });
});

describe('runtime telemetry: header attribution and log mirroring', () => {
  it('does not report a Request header that init.headers replaced', async () => {
    const events: TelemetryHttpStartEvent[] = [];
    const f = wrapFetch(async () => new Response('{}', { status: 200 }), {
      hooks: { beforeRequest: (e) => events.push(e) },
    });
    const tp = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    const req = new Request('https://api.test/x', {
      headers: { traceparent: tp, 'x-camunda-sdk-operation-key': 'k' },
    });
    await f(req, { headers: { 'x-other': '1' } });
    await f(req, { headers: new Headers() });
    await f(req, { headers: [] });
    await f(req);
    expect(events.map((e) => [e.traceparent, e.operationKey])).toEqual([
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [tp, 'k'],
    ]);
  });

  it('keeps automatic trace-level HTTP log mirroring when telemetry hooks are supplied', async () => {
    for (const hooked of [false, true]) {
      const logs: string[] = [];
      const client = createCamundaClient({
        fetch: (async () =>
          new Response('{}', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as any,
        config: { ...BASE_CONFIG, CAMUNDA_SDK_LOG_LEVEL: 'trace' } as any,
        log: {
          level: 'trace',
          transport: (e) => logs.push(e.args.map((a) => String(a)).join(' ')),
        },
        ...(hooked ? { telemetry: { hooks: { beforeRequest: () => {} } } } : {}),
      });
      await client.getTopology();
      expect(logs.some((l) => /op=GET .*http\.start/.test(l))).toBe(true);
    }
  });

  it('honours an explicit CAMUNDA_SDK_TELEMETRY_LOG=false with telemetry hooks', async () => {
    const logs: string[] = [];
    const client = createCamundaClient({
      fetch: (async () => new Response('{}', { status: 200 })) as any,
      config: {
        ...BASE_CONFIG,
        CAMUNDA_SDK_LOG_LEVEL: 'trace',
        CAMUNDA_SDK_TELEMETRY_LOG: false,
      } as any,
      log: { level: 'trace', transport: (e) => logs.push(e.args.map((a) => String(a)).join(' ')) },
      telemetry: { hooks: { beforeRequest: () => {} } },
    });
    await client.getTopology();
    expect(logs.some((l) => /http\.start/.test(l))).toBe(false);
  });
});
