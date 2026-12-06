import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 27): OAuth audience / endpoint change replaces the socket. */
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
  if (url.includes('/oauth/token')) return json({ access_token: 't', expires_in: 3600 });
  if (url.endsWith('/v2/topology')) return json({ nano: { falconPath: '/falcon' } });
  if (url.endsWith('/jobs/activation')) {
    await new Promise((r) => setTimeout(r, 20));
    return json({ jobs: [] });
  }
  return new Response(null, { status: 204 });
}) as any;

const base = {
  CAMUNDA_REST_ADDRESS: 'http://nano:8080',
  CAMUNDA_AUTH_STRATEGY: 'OAUTH',
  CAMUNDA_OAUTH_URL: 'http://idp/oauth/token',
  CAMUNDA_CLIENT_ID: 'id',
  CAMUNDA_CLIENT_SECRET: 's1',
  CAMUNDA_TOKEN_AUDIENCE: 'aud-1',
  CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
  CAMUNDA_WORKER_TRANSPORT: 'falcon',
} as any;

describe('OAuth reconfiguration closes the obsolete Falcon socket', () => {
  for (const [name, change] of [
    ['audience', { CAMUNDA_TOKEN_AUDIENCE: 'aud-2' }],
    ['client secret', { CAMUNDA_CLIENT_SECRET: 's2' }],
    ['endpoint', { CAMUNDA_REST_ADDRESS: 'http://nano2:8080' }],
  ] as const) {
    it(`${name} change closes the old socket and does not reconnect it`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      const w: any = c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        jobHandler: (j: any) => j.complete(),
      } as any);
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));

      c.configure({ config: { ...base, ...change } } as any);
      const ws2 = await FakeWebSocket.next();
      expect(ws2).not.toBe(ws);
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      // The superseded socket is closed once no worker uses it, and never redialled.
      await vi.waitFor(() => expect(ws.closedWith).not.toBeUndefined());
      await new Promise((r) => setTimeout(r, 50));
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(w.transport).toBe('falcon');
      c.stopAllWorkers();
    });
  }
});

describe('retiring a socket that is already reconnecting', () => {
  it('stops the running reconnect loop: no further dial of the obsolete endpoint', async () => {
    const { FalconTransport } = await import('../src/runtime/falcon/transport');
    const t: any = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
    });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await p;
    t.subs.set('a', {}); // a live worker keeps it from idle-closing
    ws.close(); // link drops: the reconnect loop starts and is in backoff
    await new Promise((r) => setTimeout(r, 0));
    expect(t.reconnecting).toBe(true);
    t.retire();
    await new Promise((r) => setTimeout(r, 2500)); // longer than the max backoff
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(t.reconnecting).toBe(false);
  });
});

describe('reconfiguration while a Falcon handler is still running', () => {
  for (const [name, change] of [
    ['audience', { CAMUNDA_TOKEN_AUDIENCE: 'aud-2' }],
    ['client secret', { CAMUNDA_CLIENT_SECRET: 's2' }],
    ['endpoint', { CAMUNDA_REST_ADDRESS: 'http://nano2:8080' }],
  ] as const) {
    it(`${name} change keeps the old socket open until the job completes on it`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      let finish!: () => void;
      const gate = new Promise<void>((r) => {
        finish = r;
      });
      c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        jobHandler: async (j: any) => {
          await gate;
          return j.complete();
        },
      } as any);
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
      await new Promise((r) => setTimeout(r, 10));

      c.configure({ config: { ...base, ...change } } as any);
      const ws2 = await FakeWebSocket.next();
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(ws.closedWith).toBeUndefined();

      finish();
      await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
      const corr = ws.sentOfType('completeJob')[0].corr;
      ws.serverSend({ type: 'commandResult', corr, status: 204, body: null });
      // Released once the activation settled: the retired socket now closes.
      await vi.waitFor(() => expect(ws.closedWith).not.toBeUndefined());
      c.stopAllWorkers();
    });
  }
});

describe('Falcon activations that end before the handler runs release their socket hold', () => {
  const failing = { safeParse: () => ({ success: false, error: { issues: [] } }) };
  const throwing = {
    safeParse: () => {
      throw new Error('boom');
    },
  };
  for (const [name, extra] of [
    ['invalid variables', { inputSchema: failing }],
    ['invalid custom headers', { customHeadersSchema: failing }],
    ['preparation error', { inputSchema: throwing }],
  ] as const) {
    it(`${name}: the retired socket closes once the failJob settles`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        validateSchemas: true,
        ...extra,
        jobHandler: (j: any) => j.complete(),
      } as any);
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
      await vi.waitFor(() => expect(ws.sentOfType('failJob')).toHaveLength(1));
      const corr = ws.sentOfType('failJob')[0].corr;
      ws.serverSend({ type: 'commandResult', corr, status: 204, body: null });
      await new Promise((r) => setTimeout(r, 10));

      c.configure({ config: { ...base, CAMUNDA_REST_ADDRESS: 'http://nano2:8080' } } as any);
      const ws2 = await FakeWebSocket.next();
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      await vi.waitFor(() => expect(ws.closedWith).not.toBeUndefined());
      c.stopAllWorkers();
    });
  }
});
