import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import {
  _setTransportLoader,
  closeFalconTransport,
  selectWorkerTransport,
} from '../src/runtime/falcon/selection';
import { FalconTransport } from '../src/runtime/falcon/transport';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * Follow-up to PR 844 (issue 846):
 * 1. Credential rotation must close the obsolete Falcon transport: socket closed, heartbeat
 *    stopped, reconnect loop stopped, no further dials.
 * 2. A transport selection that never completes must fail the test with a bounded timeout and
 *    a clear error, and selection itself must settle when a step of it stalls.
 */
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  _setTransportLoader();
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

/** The obsolete transport holds no live resources: no socket, timer or reconnect loop. */
function expectReleased(t: any) {
  expect(t.closed).toBe(true);
  expect(t.isOpen).toBe(false);
  expect(t.heartbeat).toBeNull();
  expect(t.reconnectAbort).toBeNull();
  expect(t.reconnecting).toBe(false);
}

const rotations = [
  ['client secret', { CAMUNDA_CLIENT_SECRET: 's2' }],
  ['client id', { CAMUNDA_CLIENT_ID: 'id2' }],
  ['audience', { CAMUNDA_TOKEN_AUDIENCE: 'aud-2' }],
  ['endpoint', { CAMUNDA_REST_ADDRESS: 'http://nano2:8080' }],
] as const;

describe('credential rotation while a Falcon socket is open', () => {
  for (const [name, change] of rotations) {
    it(`${name}: closes the old transport, stops its heartbeat and never redials it`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      const w: any = c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        jobHandler: (j: any) => j.complete(),
      } as any);
      const ws = await FakeWebSocket.next();
      // A live heartbeat: its timer must not survive the rotation.
      ws.serverSend({ type: 'welcome', heartbeatMs: 1000 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      const old: any = w._falcon;
      expect(old).toBeTruthy();
      expect(old.heartbeat).not.toBeNull();

      c.configure({ config: { ...base, ...change } } as any);
      const ws2 = await FakeWebSocket.next();
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      await vi.waitFor(() => expect(ws.closedWith).not.toBeUndefined());
      await vi.waitFor(() => expectReleased(old));

      // Longer than the maximum reconnect backoff and a heartbeat period: nothing redials
      // the obsolete endpoint/identity, and the old socket sends no further frames.
      const sentBefore = ws.sent.length;
      await new Promise((r) => setTimeout(r, 2200));
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(ws.sent.length).toBe(sentBefore);
      expect(w._falcon).not.toBe(old);
      c.stopAllWorkers();
      await vi.waitFor(() => expectReleased(w._falcon ?? old));
    });

    it(`${name}: a rotation during the old socket's reconnect backoff stops that loop`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      const w: any = c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        jobHandler: (j: any) => j.complete(),
      } as any);
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      const old: any = w._falcon;
      ws.close(1006); // link drops: the old transport enters its reconnect loop
      await vi.waitFor(() => expect(old.reconnecting).toBe(true));

      // The backoff is jittered: the old transport may already have redialled before the
      // rotation. Those sockets predate it; what matters is that none is dialled after it.
      const before = FakeWebSocket.instances.length;
      for (const x of FakeWebSocket.instances) x.claimed = true;
      c.configure({ config: { ...base, ...change } } as any);
      const ws2 = await FakeWebSocket.next();
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      await vi.waitFor(() => expectReleased(old));
      // Every socket of the old transport is closed.
      for (const x of FakeWebSocket.instances.slice(0, before))
        await vi.waitFor(() => expect(x.closedWith).not.toBeUndefined());
      await new Promise((r) => setTimeout(r, 2200)); // longer than the max reconnect backoff
      // Only the replacement socket was dialled after the rotation.
      expect(FakeWebSocket.instances.slice(before)).toEqual([ws2]);
      c.stopAllWorkers();
    });
  }
});

/** A selection client whose credential lookup never settles. */
function stalledAuthClient(mode: 'auto' | 'falcon') {
  const cfg = {
    restAddress: 'http://nano:8080/v2',
    falcon: { transport: mode, connectTimeoutMs: 50 },
  };
  const quiet = { warn() {}, info() {} };
  return {
    getConfig: () => cfg,
    getAuthHeaders: () => new Promise<Record<string, string>>(() => {}),
    _fetch: async () => json({ nano: { falconPath: '/falcon' } }),
    logger: () => ({ scope: () => quiet }),
  };
}

describe('a stalled transport selection fails within a bound', () => {
  it('the test helper turns a selection that never completes into a clear, bounded failure', async () => {
    const never = new Promise(() => {});
    const t0 = Date.now();
    await expect(bounded(never, 50, 'Falcon transport selection')).rejects.toThrow(
      /Falcon transport selection did not complete within 50ms/
    );
    expect(Date.now() - t0).toBeLessThan(1000);
    // No socket is ever opened: waiting for one fails clearly instead of hanging.
    await expect(FakeWebSocket.next(50)).rejects.toThrow(/no Falcon socket was opened within 50ms/);
  });

  it('connect() rejects with ConnectTimeoutError when the credential lookup never resolves', async () => {
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      headers: () => new Promise(() => {}),
      connectTimeoutMs: 50,
    });
    await expect(bounded(t.connect(), 2000, 'Falcon connect')).rejects.toMatchObject({
      name: 'ConnectTimeoutError',
    });
    t.close();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('auto: a credential lookup that never resolves falls back to REST within the bound', async () => {
    const client = stalledAuthClient('auto');
    const sel = await bounded(
      selectWorkerTransport(client as any),
      8000,
      'Falcon transport selection'
    );
    expect(sel.kind).toBe('rest');
    closeFalconTransport(client);
  }, 15_000);

  it('auto: a transport module that never loads falls back to REST within the bound', async () => {
    _setTransportLoader(() => new Promise(() => {}));
    const client = stalledAuthClient('auto');
    (client as any).getAuthHeaders = async () => ({});
    const sel = await bounded(
      selectWorkerTransport(client as any),
      2000,
      'Falcon transport selection'
    );
    expect(sel.kind).toBe('rest');
    closeFalconTransport(client);
  });
});
