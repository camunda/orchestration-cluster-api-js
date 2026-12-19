import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { _setWsImporter, falconCommandClient } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 22): transport/TLS rechecks and per-activation binding. */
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

const toRest: Array<[string, 'auto' | 'falcon', Record<string, string>]> = [
  ['auto → rest mode', 'auto', { CAMUNDA_WORKER_TRANSPORT: 'rest' }],
  ['falcon → rest mode', 'falcon', { CAMUNDA_WORKER_TRANSPORT: 'rest' }],
  ['auto + custom TLS', 'auto', { CAMUNDA_MTLS_CA: 'ca-pem' }],
];

describe('transport and TLS rechecks after a Falcon subscription', () => {
  for (const [what, mode, change] of toRest) {
    it(`${what}: unsubscribes, does not run pushed jobs, polls REST`, async () => {
      const { c, w, calls, handled, config } = setup(mode);
      const ws = await subscribed(w);
      c.configure({ config: { ...config, ...change } } as any);
      ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
      await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
      expect(handled).toEqual([]);
      expect(w.transport).toBe('rest');
      c.stopAllWorkers();
    });
  }

  // Issue #873: on Node the socket carries custom TLS via `ws`; without it, forced Falcon stops.
  it('forced falcon + custom TLS (ws missing): stops the worker', async () => {
    const { c, w, calls, handled, config } = setup('falcon');
    const ws = await subscribed(w);
    c.configure({ config: { ...config, CAMUNDA_MTLS_CA: 'ca-pem' } } as any);
    ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(handled).toEqual([]);
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    expect((w as any)._stopped).toBe(true);
    c.stopAllWorkers();
  });
});

describe('per-activation binding', () => {
  it('automatic failure of a Falcon job goes over its own socket after a switch to REST', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c, w, calls, config } = setup('auto', async () => {
      await gate;
      throw new Error('boom');
    });
    const ws = await subscribed(w);
    ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect((w as any)._activation.inFlight).toBe(1));
    c.configure({ config: { ...config, CAMUNDA_SDK_VALIDATION: 'req:none,res:strict' } } as any);
    ws.serverSend({ type: 'job', job: { jobKey: '8', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    release();
    await vi.waitFor(() => expect(ws.sentOfType('failJob')).toHaveLength(1));
    expect((ws.sentOfType('failJob')[0] as any).jobKey).toBe('7');
    expect(calls.some((u) => u.includes('/jobs/7'))).toBe(false);
    c.stopAllWorkers();
  });

  it('a Falcon job keeps its slot until its command is acknowledged after a switch to REST', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { c, w, config } = setup('auto', async (j: any) => {
      void j.complete().catch(() => {});
      await gate; // the handler returns only after the worker switched to REST
      return { done: true };
    });
    const ws = await subscribed(w);
    ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    c.configure({ config: { ...config, CAMUNDA_SDK_VALIDATION: 'req:none,res:strict' } } as any);
    ws.serverSend({ type: 'job', job: { jobKey: '8', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect((w as any)._activation.inFlight).toBe(1);
    const corr = (ws.sentOfType('completeJob')[0] as any).corr;
    ws.serverSend({ type: 'commandResult', corr, status: 204, body: null });
    await vi.waitFor(() => expect((w as any)._activation.inFlight).toBe(0));
    c.stopAllWorkers();
  });
});

describe('exact-address mode is part of the bound endpoint', () => {
  it('command client refuses REST fallback after exact mode toggles', async () => {
    const cfg = { restAddress: 'https://g/proxy/v2', restAddressExact: false };
    const rest: any = { getConfig: () => cfg, failJob: vi.fn(async () => undefined) };
    const transport: any = { failJob: () => null };
    const cmd: any = falconCommandClient(rest, transport, cfg.restAddress);
    cfg.restAddressExact = true;
    await expect(
      Promise.resolve().then(() => cmd.failJob({ jobKey: '1', errorMessage: 'x' }))
    ).rejects.toThrow(/endpoint changed/);
  });
});
