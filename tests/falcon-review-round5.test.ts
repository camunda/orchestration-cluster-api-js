import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { closeFalconTransport, selectWorkerTransport } from '../src/runtime/falcon/selection';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 5). */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

async function connected() {
  const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
  const p = t.connect();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 1 });
  await p;
  return { t, ws };
}

describe('every REST job action of a Falcon socket stays on its endpoint', () => {
  it.each([
    ['completeJob', { jobKey: '1', variables: {}, jobLeaseToken: 'L' }],
    ['failJob', { jobKey: '1', retries: 1, errorMessage: 'x', jobLeaseToken: 'L' }],
    ['throwJobError', { jobKey: '1', errorCode: 'E', jobLeaseToken: 'L' }],
    ['cancelProcessInstance', { processInstanceKey: '9' }],
    ['updateJob', { jobKey: '1', changeset: { retries: 1 } }],
  ])('%s uses the address bound at selection, not the current one', async (op, req) => {
    const { t } = await connected();
    // The client has already moved to B, but the socket was selected for A.
    const cfg = { restAddress: 'http://b/v2' };
    const rest: any = { getConfig: () => cfg };
    for (const m of [
      'completeJob',
      'failJob',
      'throwJobError',
      'cancelProcessInstance',
      'updateJob',
    ])
      rest[m] = vi.fn(async () => 'rest');
    const c: any = falconCommandClient(rest, t, 'http://a/v2');
    await expect(c[op](req)).rejects.toMatchObject({
      name: 'FalconJobCommandError',
      operationId: op,
    });
    cfg.restAddress = 'http://a/v2';
    await expect(c[op](req)).resolves.toBe('rest');
    expect(rest[op]).toHaveBeenCalledTimes(1);
    t.close();
  });
});

describe('selection binds credentials and the command client to its endpoint', () => {
  function client(cfg: { restAddress: string }, getAuthHeaders: () => Promise<any>) {
    return {
      getConfig: () => ({ restAddress: cfg.restAddress, falcon: { transport: 'falcon' as any } }),
      getAuthHeaders,
      logger: () => ({ scope: () => ({ warn() {}, info() {} }) }),
    };
  }

  it('reports the address it selected for', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const cfg = { restAddress: 'http://a/v2' };
    const c = client(cfg, async () => ({}));
    const s = selectWorkerTransport(c);
    (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
    expect(await s).toMatchObject({ kind: 'falcon', restAddress: 'http://a/v2' });
    closeFalconTransport(c);
  });

  it.each(['before', 'during'])(
    'never resolves headers for a socket whose endpoint changed %s the auth lookup',
    async (when) => {
      vi.stubGlobal('WebSocket', FakeWebSocket);
      const cfg = { restAddress: 'http://a/v2' };
      let lookups = 0;
      const c = client(cfg, async () => {
        lookups += 1;
        if (when === 'during' && lookups > 1) cfg.restAddress = 'http://b/v2';
        return { authorization: `Bearer ${cfg.restAddress}` };
      });
      const s = selectWorkerTransport(c);
      (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
      const sel: any = await s;
      if (when === 'before') cfg.restAddress = 'http://b/v2';
      await expect(sel.transport.headers()).rejects.toThrow(/endpoint changed/);
      closeFalconTransport(c);
    }
  );
});

describe('a failed subscription replay on welcome resets the connection', () => {
  it('rejects the handshake and leaves the transport not open', async () => {
    const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
    (t as any).subs.set('pay', {
      jobType: 'pay',
      worker: 'w',
      credits: 1,
      timeoutMs: 1,
      fetchVariables: null,
      onJob() {},
    });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    (ws as any).send = () => {
      throw new Error('write failed');
    };
    ws.serverSend({ type: 'welcome', submissionCredits: 1 });
    await expect(p).rejects.toThrow('write failed');
    expect((t as any).open).toBe(false);
    expect((t as any).ws).toBeNull();
    expect(ws.closedWith).toBe(1011);
    t.close();
  });
});

describe('zero-delay subscribe retries yield through the clock', () => {
  it('sleeps between retries even when the backoff is 0ms', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
      fetch: (async () => new Response(null, { status: 204 })) as any,
    });
    const w: any = c.createJobWorker({
      jobType: 'c',
      autoStart: false,
      pollBackoffMinMs: 0,
      pollBackoffMaxMs: 0,
      pollIntervalMs: 0,
      jobHandler: (j: any) => j.complete(),
    } as any);
    const sel = w._selectTransport();
    (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
    await sel;
    const sleep = vi.spyOn(c.clock as any, 'sleep');
    let attempts = 0;
    w._falcon = {
      subscribe: () => {
        attempts += 1;
        return attempts < 3 ? Promise.reject(new Error('sub failed')) : Promise.resolve();
      },
      unsubscribe() {},
    };
    await w._beginFalcon(0);
    await vi.waitFor(() => expect(attempts).toBe(3));
    expect(sleep).toHaveBeenCalledTimes(2);
    c.stopAllWorkers();
  });
});
