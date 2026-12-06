import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestClock } from '../src/runtime/clock';
import { closeFalconTransport, selectWorkerTransport } from '../src/runtime/falcon/selection';
import { FalconTransport } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 3). */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

function client(cfg: { restAddress: string; transport: string }) {
  return {
    getConfig: () => ({
      restAddress: cfg.restAddress,
      falcon: { transport: cfg.transport as any },
    }),
    getAuthHeaders: async () => ({}),
    logger: () => ({ scope: () => ({ warn() {}, info() {} }) }),
  };
}

describe('selection is invalidated by reconfiguration', () => {
  it('a mode change (rest -> falcon) reselects', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const cfg = { restAddress: 'http://a/v2', transport: 'rest' };
    const c = client(cfg);
    expect((await selectWorkerTransport(c)).kind).toBe('rest');
    cfg.transport = 'falcon';
    const sel = selectWorkerTransport(c);
    (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
    expect((await sel).kind).toBe('falcon');
    closeFalconTransport(c);
  });

  it('an endpoint change opens a new socket and stop closes both', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const cfg = { restAddress: 'http://a/v2', transport: 'falcon' };
    const c = client(cfg);
    const s1 = selectWorkerTransport(c);
    (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
    const a: any = await s1;
    cfg.restAddress = 'http://b/v2';
    const s2 = selectWorkerTransport(c);
    (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
    const b: any = await s2;
    expect(b.transport).not.toBe(a.transport);
    expect(b.transport.url).toContain('//b');
    closeFalconTransport(c);
    expect(a.transport.closed).toBe(true);
    expect(b.transport.closed).toBe(true);
  });
});

describe('a rejected createInstance with awaitCompletion settles', () => {
  it.each([404, 400, 500])('status %i returns without waiting for completion', async (status) => {
    const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
    const p0 = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 1 });
    await p0;
    const p = t.createInstance({ processDefinitionId: 'x', awaitCompletion: true });
    await vi.waitFor(() => expect(ws.sentOfType('createInstance')).toHaveLength(1));
    const frame: any = ws.sentOfType('createInstance')[0];
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status });
    const r = await p;
    expect(r.status).toBe(status);
    expect(r.completion).toBeUndefined();
    expect((t as any).awaits.size).toBe(0);
    t.close();
  });
});

describe('close cancels the reconnect backoff', () => {
  it('a held backoff sleep settles the shared reconnect promise on close', async () => {
    const clock = createTestClock({ autoAdvance: false });
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      clock,
      random: { next: () => 0.5 },
    } as any);
    const p0 = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await p0;
    ws.close();
    await vi.waitFor(() => expect(clock.sleeps).toHaveLength(1));
    expect((t as any).reconnecting).toBe(true);
    const shared = (t as any).connectPromise as Promise<void>;
    expect(shared).toBeTruthy();
    t.close();
    await shared;
    expect((t as any).reconnecting).toBe(false);
  });
});
