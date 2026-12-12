import { Context } from 'effect';
import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { ObservabilityBridge } from '../src/effect-observability';

const cfg = {
  CAMUNDA_REST_ADDRESS: 'https://example.test',
  CAMUNDA_TOKEN_AUDIENCE: 'example',
  CAMUNDA_OAUTH_URL: 'https://auth.test',
  CAMUNDA_OAUTH_GRANT_TYPE: 'client_credentials',
  CAMUNDA_SDK_LOG_LEVEL: 'trace',
} as any;

describe('auto-mirror policy is the same at construction and configure()', () => {
  for (const variant of ['no telemetry', 'hooks only'] as const) {
    it(`keeps trace-level HTTP log mirroring after configure() with ${variant}`, async () => {
      const logs: string[] = [];
      const fetchMock = async () =>
        new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      const log = {
        level: 'trace' as const,
        transport: (e: any) =>
          logs.push(...e.args.map((a: any) => (typeof a === 'string' ? a : JSON.stringify(a)))),
      };
      const client = createCamundaClient({ fetch: fetchMock as any, config: cfg, log });
      client.configure({
        fetch: fetchMock as any,
        config: cfg,
        log,
        ...(variant === 'hooks only' ? { telemetry: { hooks: {} } } : {}),
      });
      await (client as any).getTopology();
      expect(logs.some((l) => /http\.start/.test(l))).toBe(true);
    });
  }
});

describe('ObservabilityBridge keeps attribution until the terminal HTTP hook', () => {
  const ev = (key: string, type: 'http.error' | 'http.end') =>
    ({
      type,
      operationKey: key,
      method: 'GET',
      url: 'u',
      ts: 0,
      durationMs: 1,
      requestId: 'r',
      attempt: 1,
      status: 200,
      errorKind: 'abort',
      message: 'aborted',
    }) as any;

  for (const terminal of ['http.error', 'http.end'] as const) {
    it(`untrack before ${terminal} still attributes the event to the operation span`, () => {
      const bridge = new ObservabilityBridge({ metrics: false });
      const events: string[] = [];
      const span = { event: (n: string) => events.push(n), attribute: () => {} } as any;
      const { key, untrack } = bridge.track(Context.empty() as any, span);
      const hooks = bridge.hooks();
      hooks.beforeRequest!({ ...ev(key, 'http.end'), type: 'http.start' } as any);
      untrack(); // interruption: finalizer runs before the aborted fetch rejects
      const term = terminal === 'http.error' ? hooks.requestError! : hooks.afterResponse!;
      term(ev(key, terminal));
      expect(events).toEqual(['http.start', terminal]);
      // and the entry is released afterwards
      term(ev(key, terminal));
      expect(events).toEqual(['http.start', terminal]);
    });
  }

  it('untrack with nothing sent drops the entry immediately', () => {
    const bridge = new ObservabilityBridge({ metrics: false });
    const events: string[] = [];
    const span = { event: (n: string) => events.push(n), attribute: () => {} } as any;
    const { key, untrack } = bridge.track(Context.empty() as any, span);
    untrack();
    bridge.hooks().requestError!(ev(key, 'http.error'));
    expect(events).toEqual([]);
  });
});
