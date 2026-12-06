import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { falconSelectionKey, selectWorkerTransport } from '../src/runtime/falcon/selection';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 25): reconfiguration and the active Falcon socket. */
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

const fetch = vi.fn(async (input: any) => {
  const url = String(input?.url ?? input);
  if (url.endsWith('/v2/topology')) return json({ nano: { falconPath: '/falcon' } });
  if (url.endsWith('/jobs/activation')) {
    await new Promise((r) => setTimeout(r, 20));
    return json({ jobs: [] });
  }
  return new Response(null, { status: 204 });
}) as any;

const base = {
  CAMUNDA_REST_ADDRESS: 'http://nano:8080',
  CAMUNDA_AUTH_STRATEGY: 'BASIC',
  CAMUNDA_BASIC_AUTH_USERNAME: 'u',
  CAMUNDA_BASIC_AUTH_PASSWORD: 'p1',
  CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
  CAMUNDA_WORKER_TRANSPORT: 'falcon',
} as any;

async function startWorker(c: any) {
  const w: any = c.createJobWorker({
    jobType: 'a',
    maxParallelJobs: 1,
    jobHandler: (j: any) => j.complete(),
  } as any);
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
  await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
  return { w, ws };
}

describe('selection key is content-based', () => {
  it('an unrelated configure() keeps the cached selection (no second socket)', async () => {
    const c: any = createCamundaClient({ config: base, fetch });
    await startWorker(c);
    const key = falconSelectionKey(c);
    c.configure({ config: { ...base, CAMUNDA_SDK_LOG_LEVEL: 'debug' } } as any);
    expect(falconSelectionKey(c)).toBe(key);
    c.createJobWorker({ jobType: 'b', jobHandler: (j: any) => j.complete() } as any);
    await new Promise((r) => setTimeout(r, 30));
    expect(FakeWebSocket.instances).toHaveLength(1);
    c.stopAllWorkers();
  });

  it('a missing falcon member resolves to REST', async () => {
    const client = {
      getConfig: () => ({ restAddress: 'http://x' }),
      getAuthHeaders: async () => ({}),
      logger: () => ({ scope: () => ({ info() {}, warn() {} }) }),
    } as any;
    await expect(selectWorkerTransport(client)).resolves.toEqual({ kind: 'rest' });
  });
});

describe('active subscription after reconfiguration', () => {
  for (const [name, change] of [
    ['credentials', { CAMUNDA_BASIC_AUTH_PASSWORD: 'p2' }],
    ['endpoint', { CAMUNDA_REST_ADDRESS: 'http://nano2:8080' }],
  ] as const) {
    it(`${name} change reselects and resubscribes on a new socket`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      const { w, ws } = await startWorker(c);
      c.configure({ config: { ...base, ...change } } as any);
      const ws2 = await FakeWebSocket.next();
      expect(ws2).not.toBe(ws);
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      expect(w._falcon).not.toBeNull();
      expect(ws2.url).toContain(name === 'endpoint' ? 'nano2' : 'nano:');
      expect(w.transport).toBe('falcon');
      c.stopAllWorkers();
    });
  }

  it('custom TLS stops the shared socket from reconnecting after a drop', async () => {
    const c: any = createCamundaClient({
      config: { ...base, CAMUNDA_WORKER_TRANSPORT: 'auto' },
      fetch,
    });
    const { ws } = await startWorker(c);
    c.configure({
      config: { ...base, CAMUNDA_WORKER_TRANSPORT: 'auto', CAMUNDA_MTLS_CA: 'ca-pem' },
    } as any);
    ws.close();
    await new Promise((r) => setTimeout(r, 2500));
    expect(FakeWebSocket.instances).toHaveLength(1);
    c.stopAllWorkers();
  }, 10_000);
});
