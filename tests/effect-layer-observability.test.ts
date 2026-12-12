/*
 * Issue #942: both Effect layer constructors — `layer()` and `layerFromConfig()` — must
 * build their client inside the providing fiber's context, so SDK logs reach a supplied
 * Effect `Logger` and HTTP retry metrics land in a private `MetricRegistry`; and both
 * must accept the Effect observability options.
 */
import { ConfigProvider, Effect, Layer, Logger, Metric } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { CamundaEffect, type CamundaEffectOptions, layer } from '../src/effect';
import { type CamundaConfigLayerOptions, layerFromConfig } from '../src/effect-config';
import { CamundaMetrics } from '../src/effect-observability';

const ENV = {
  CAMUNDA_REST_ADDRESS: 'https://api.test',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: '1',
  CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: '2',
} as const;

/** Answers 429 once, then 200 — exactly one HTTP retry. */
function retryOnceFetch() {
  let i = 0;
  return (async () =>
    new Response(JSON.stringify({}), {
      status: i++ === 0 ? 429 : 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

type Opts = Pick<CamundaEffectOptions, 'fetch' | 'log' | 'observability'>;
const constructors: Array<[string, (o: Opts) => Layer.Layer<CamundaEffect, unknown>]> = [
  ['layer()', (o) => layer({ ...o, config: ENV as any })],
  [
    'layerFromConfig()',
    (o) =>
      layerFromConfig(o).pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...ENV } })))
      ),
  ],
];

describe.each(constructors)('%s uses the providing fiber context', (_name, make) => {
  it('routes SDK logs into a supplied Effect Logger', async () => {
    const lines: Array<{ level: string; message: unknown }> = [];
    const capture = Logger.make((o) => {
      lines.push({ level: o.logLevel, message: o.message });
    });
    const program = Effect.gen(function* () {
      const camunda = yield* CamundaEffect;
      (camunda.inner as any)._log.warn('layer-log-check');
    }).pipe(
      Effect.provide(make({ log: { level: 'warn' } })),
      Effect.provide(Logger.layer([capture]))
    );
    await Effect.runPromise(program);
    const hit = lines.find((l) => JSON.stringify(l.message).includes('layer-log-check'));
    expect(hit?.level).toBe('Warn');
  });

  it('records HTTP retry metrics into a private MetricRegistry', async () => {
    const registry = new Map();
    const program = Effect.gen(function* () {
      const camunda = yield* CamundaEffect;
      yield* camunda.getTopology();
      return (yield* Metric.value(
        Metric.withAttributes(CamundaMetrics.httpRetries, {
          operation: 'getTopology',
          reason: 'http-429',
        })
      )).count;
    }).pipe(
      Effect.provide(make({ fetch: retryOnceFetch() })),
      Effect.provide(Logger.layer([])),
      Effect.provideService(Metric.MetricRegistry, registry)
    );
    // Read the counter back from the SAME private registry the layer was built in.
    expect(await Effect.runPromise(program)).toBe(1);
  });
});

describe('layerFromConfig() options', () => {
  it('accepts the Effect observability options', () => {
    expectTypeOf<{
      observability: { propagateTraceContext: false };
    }>().toExtend<CamundaConfigLayerOptions>();
    // Compile-time check: this call must type-check.
    const l = layerFromConfig({ observability: { propagateTraceContext: false } });
    expect(l).toBeDefined();
  });
});
