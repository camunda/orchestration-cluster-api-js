import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { _setWsImporter } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 23): configure() re-checks a
 * subscribed Falcon worker immediately, without waiting for the next pushed job. */
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const base = {
  CAMUNDA_REST_ADDRESS: 'http://nano:8080',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
};

function setup(transport: 'auto' | 'falcon', handler?: (j: any) => any) {
  const calls: string[] = [];
  const fetch = vi.fn(async (input: any) => {
    const url = String(input?.url ?? input);
    calls.push(url);
    if (url.endsWith('/v2/topology')) return json({ nano: { falconPath: '/falcon' } });
    if (url.endsWith('/jobs/activation')) {
      await new Promise((r) => setTimeout(r, 20));
      return json({ jobs: [] });
    }
    return new Response(null, { status: 204 });
  }) as any;
  const config = { ...base, CAMUNDA_WORKER_TRANSPORT: transport } as any;
  const c = createCamundaClient({ config, fetch });
  const handled: string[] = [];
  const w = c.createJobWorker({
    jobType: 'a',
    maxParallelJobs: 1,
    jobHandler:
      handler ??
      ((j: any) => {
        handled.push(String(j.jobKey));
        return j.complete();
      }),
  } as any);
  return { c, w, calls, handled, config };
}

async function subscribed(w: any) {
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
  await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
  expect(w.transport).toBe('falcon');
  return ws;
}

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
// Custom TLS needs the `ws` package (issue #873); these cases cover the "ws not installed"
// fallback, so a real socket is never dialled.
beforeEach(() =>
  _setWsImporter(async () => {
    throw new Error('Cannot find module ws');
  })
);
afterEach(() => {
  _setWsImporter();
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

const changes: Array<[string, 'auto' | 'falcon', Record<string, string>]> = [
  ['auto → rest mode', 'auto', { CAMUNDA_WORKER_TRANSPORT: 'rest' }],
  ['falcon → rest mode', 'falcon', { CAMUNDA_WORKER_TRANSPORT: 'rest' }],
  ['auto + custom TLS', 'auto', { CAMUNDA_MTLS_CA: 'ca-pem' }],
  ['auto + other tenant', 'auto', { CAMUNDA_DEFAULT_TENANT_ID: 'other' }],
  ['auto + response validation', 'auto', { CAMUNDA_SDK_VALIDATION: 'req:none,res:strict' }],
];

describe('configure() moves an idle Falcon worker without a pushed job', () => {
  for (const [what, mode, change] of changes) {
    it(`${what}: unsubscribes and starts REST polling`, async () => {
      const { c, w, calls, config } = setup(mode);
      await subscribed(w);
      c.configure({ config: { ...config, ...change } } as any);
      await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
      expect(w.transport).toBe('rest');
      expect((w as any)._falconSub).toBeNull();
      c.stopAllWorkers();
    });
  }

  // Issue #873: on Node the socket carries custom TLS via `ws`; without it, forced Falcon stops.
  it('forced falcon + custom TLS (ws missing): stops the idle worker', async () => {
    const { c, w, calls, config } = setup('falcon');
    await subscribed(w);
    c.configure({ config: { ...config, CAMUNDA_MTLS_CA: 'ca-pem' } } as any);
    await vi.waitFor(() => expect((w as any)._stopped).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });

  it('an unrelated change keeps the Falcon subscription', async () => {
    const { c, w, config } = setup('auto');
    await subscribed(w);
    c.configure({ config: { ...config, CAMUNDA_SDK_LOG_LEVEL: 'error' } } as any);
    expect(w.transport).toBe('falcon');
    expect((w as any)._falconSub).not.toBeNull();
    c.stopAllWorkers();
  });
});
