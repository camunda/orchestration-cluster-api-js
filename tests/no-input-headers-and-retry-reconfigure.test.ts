import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { createCamundaEffectClient } from '../src/effect';
import * as Facade from '../src/facade/operations.gen';
import { client as defaultHeyClient } from '../src/gen/client.gen';
import { operations } from '../src/gen/operationMetadata.gen';
import * as Ops from '../src/gen/operations.gen';
import { createCamundaClient } from '../src/index';
import type { TelemetryRetryEvent } from '../src/runtime/telemetry';

// PR 936 review: (1) headers passed to a Promise-style no-input call must be sent;
// (2) retry telemetry after configure() must follow the new retry settings.

const BASE_CONFIG = {
  CAMUNDA_REST_ADDRESS: 'https://api.test',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
  CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
} as const;

function headersFetch() {
  const seen: Headers[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const h = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((v, k) => h.set(k, v));
    seen.push(h);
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

async function missingHeaders(
  call: (name: string, opts: { headers: Record<string, string> }) => Promise<unknown>,
  seen: Headers[]
) {
  const missing: string[] = [];
  for (const name of noInputOps) {
    const before = seen.length;
    try {
      await call(name, { headers: { 'x-custom': name } });
    } catch {
      /* the response shape is irrelevant here */
    }
    const sent = seen.slice(before);
    if (sent.length === 0 || sent.some((h) => h.get('x-custom') !== name)) missing.push(name);
  }
  return missing;
}

describe('no-input operations send caller headers on every Promise surface', () => {
  it('has no-input operations to check', () => {
    expect(noInputOps.length).toBeGreaterThan(5);
  });

  it('class methods: client.op({ headers })', async () => {
    const { fetchImpl, seen } = headersFetch();
    const client = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: BASE_CONFIG as any,
    }) as any;
    expect(await missingHeaders((n, o) => client[n](o), seen)).toEqual([]);
  }, 60_000);

  it('class methods: client.op(undefined, { headers })', async () => {
    const { fetchImpl, seen } = headersFetch();
    const client = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: BASE_CONFIG as any,
    }) as any;
    expect(await missingHeaders((n, o) => client[n](undefined, o), seen)).toEqual([]);
  }, 60_000);

  it('standalone fn: op(core, { headers })', async () => {
    const { fetchImpl, seen } = headersFetch();
    const core = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: BASE_CONFIG as any,
    });
    expect(await missingHeaders((n, o) => (Ops as any)[n](core, o), seen)).toEqual([]);
  }, 60_000);

  it('facade: op({ headers })', async () => {
    const { fetchImpl, seen } = headersFetch();
    const prev = defaultHeyClient.getConfig();
    defaultHeyClient.setConfig({ baseUrl: 'https://api.test', fetch: fetchImpl as typeof fetch });
    try {
      const facadeOps = noInputOps.filter((n) => typeof (Facade as any)[n] === 'function');
      expect(facadeOps.length).toBe(noInputOps.length);
      expect(await missingHeaders((n, o) => (Facade as any)[n](o), seen)).toEqual([]);
    } finally {
      defaultHeyClient.setConfig({ baseUrl: prev.baseUrl, fetch: prev.fetch });
    }
  }, 60_000);
});

describe('retry telemetry after configure()', () => {
  function failingFetch() {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response(JSON.stringify({}), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { fetchImpl, calls: () => calls };
  }

  it('reports retries with the reconfigured policy (attempts and delays)', async () => {
    const { fetchImpl } = failingFetch();
    const retries: TelemetryRetryEvent[] = [];
    const hooks = { retry: (e: TelemetryRetryEvent) => retries.push(e) };
    const client = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 2 } as any,
      telemetry: { hooks },
    });
    await client.getTopology().catch(() => {});
    expect(retries.map((r) => r.attempt)).toEqual([1]);

    retries.length = 0;
    client.configure({
      config: {
        ...BASE_CONFIG,
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
        CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 5,
        CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 7,
      } as any,
    });
    await client.getTopology().catch(() => {});
    expect(retries.map((r) => [r.domain, r.operationId, r.attempt])).toEqual([
      ['http', 'getTopology', 1],
      ['http', 'getTopology', 2],
      ['http', 'getTopology', 3],
    ]);
    for (const r of retries) expect(r.nextDelayMs).toBeLessThanOrEqual(7);
  });

  it('reports retries to hooks supplied to configure(), not the old ones', async () => {
    const { fetchImpl } = failingFetch();
    const old: TelemetryRetryEvent[] = [];
    const next: TelemetryRetryEvent[] = [];
    const client = createCamundaClient({
      fetch: fetchImpl as typeof fetch,
      config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 2 } as any,
      telemetry: { hooks: { retry: (e) => old.push(e) } },
    });
    client.configure({
      config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 3 } as any,
      telemetry: { hooks: { retry: (e) => next.push(e) } },
    });
    await client.getTopology().catch(() => {});
    expect(old).toEqual([]);
    expect(next.map((r) => r.attempt)).toEqual([1, 2]);
  });

  it('Effect client: reports retries with the reconfigured policy to the caller hook', async () => {
    const { fetchImpl } = failingFetch();
    const retries: TelemetryRetryEvent[] = [];
    const client = createCamundaEffectClient({
      fetch: fetchImpl as typeof fetch,
      config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 2 } as any,
      telemetry: { hooks: { retry: (e) => retries.push(e) } },
    }) as any;
    await Effect.runPromise(Effect.exit(client.getTopology()));
    expect(retries.map((r) => r.attempt)).toEqual([1]);

    retries.length = 0;
    await Effect.runPromise(
      client.configure({ config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4 } })
    );
    await Effect.runPromise(Effect.exit(client.getTopology()));
    expect(retries.map((r) => [r.domain, r.operationId, r.attempt])).toEqual([
      ['http', 'getTopology', 1],
      ['http', 'getTopology', 2],
      ['http', 'getTopology', 3],
    ]);
  });

  it('Effect client: reports retries to hooks supplied to configure(), and keeps them', async () => {
    const { fetchImpl } = failingFetch();
    const old: TelemetryRetryEvent[] = [];
    const next: TelemetryRetryEvent[] = [];
    const client = createCamundaEffectClient({
      fetch: fetchImpl as typeof fetch,
      config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 2 } as any,
      telemetry: { hooks: { retry: (e) => old.push(e) } },
    }) as any;
    await Effect.runPromise(
      client.configure({
        config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 3 },
        telemetry: { hooks: { retry: (e: TelemetryRetryEvent) => next.push(e) } },
      })
    );
    await Effect.runPromise(
      client.configure({ config: { ...BASE_CONFIG, CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 3 } })
    );
    await Effect.runPromise(Effect.exit(client.getTopology()));
    expect(old).toEqual([]);
    expect(next.map((r) => r.attempt)).toEqual([1, 2]);
  });
});
