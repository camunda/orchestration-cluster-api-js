import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _setTransportLoader,
  closeFalconTransport,
  selectWorkerTransport,
} from '../src/runtime/falcon/selection';
import { FalconTransport } from '../src/runtime/falcon/transport';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * Cancellation of Falcon connect/selection steps (PR 923 review):
 * - close() rejects a connection attempt stalled before a socket exists, and disposes its deadline;
 * - an attempt that timed out never constructs a socket when credentials / ws land late;
 * - stopping workers settles a stalled selection step at once (no timer kept alive);
 * - a reconfiguration during the probe's credential lookup never sends to the old endpoint.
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

const quiet = { warn() {}, info() {} };

describe('FalconTransport connect cancellation', () => {
  it('close() rejects an attempt stalled in credential lookup and disposes its deadline', async () => {
    const t: any = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      headers: () => new Promise(() => {}),
      connectTimeoutMs: 60_000,
    });
    const p = t.connect();
    await new Promise((r) => setTimeout(r, 10));
    t.close();
    await expect(bounded(p, 1000, 'Falcon connect')).rejects.toThrow(/falcon closed/);
    expect(t.cancelAttempt).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('credentials resolving after the attempt deadline never construct a socket', async () => {
    let release!: (h: Record<string, string>) => void;
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      headers: () => new Promise((r) => (release = r)),
      connectTimeoutMs: 30,
    });
    await expect(bounded(t.connect(), 2000, 'Falcon connect')).rejects.toMatchObject({
      name: 'ConnectTimeoutError',
    });
    release({ authorization: 'Bearer late' });
    await new Promise((r) => setTimeout(r, 20));
    expect(FakeWebSocket.instances).toHaveLength(0);
    t.close();
  });
});

function client(mode: 'auto' | 'falcon', over: Record<string, unknown> = {}) {
  const cfg: any = {
    restAddress: 'http://nano:8080/v2',
    falcon: { transport: mode, connectTimeoutMs: 60_000 },
  };
  return {
    cfg,
    getConfig(this: any) {
      return this.cfg;
    },
    getAuthHeaders: async () => ({}),
    _fetch: async () => json({ nano: { falconPath: '/falcon' } }),
    logger: () => ({ scope: () => quiet }),
    ...over,
  };
}

describe('selection steps observe shutdown', () => {
  it('stopping during a stalled transport-module load settles selection at once', async () => {
    _setTransportLoader(() => new Promise(() => {}));
    const c = client('falcon');
    const sel = selectWorkerTransport(c as any);
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    closeFalconTransport(c);
    await bounded(
      sel.then(
        (s) => s.kind,
        () => 'rejected'
      ),
      1000,
      'Falcon transport selection'
    );
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('stopping during a stalled probe credential lookup settles selection at once', async () => {
    const c = client('auto', { getAuthHeaders: () => new Promise(() => {}) });
    const sel = selectWorkerTransport(c as any);
    await new Promise((r) => setTimeout(r, 10));
    closeFalconTransport(c);
    const s = await bounded(sel, 1000, 'Falcon transport selection');
    expect(s.kind).toBe('rest');
  });
});

describe('reconfiguration during the probe credential lookup', () => {
  it('never probes the old endpoint with the replacement fetch', async () => {
    let release!: (h: Record<string, string>) => void;
    const probed: string[] = [];
    const c: any = client('auto', {
      getAuthHeaders: () => new Promise((r) => (release = r)),
    });
    c._fetch = async (u: string) => {
      probed.push(`old:${u}`);
      return json({ nano: { falconPath: '/falcon' } });
    };
    const sel = selectWorkerTransport(c);
    await new Promise((r) => setTimeout(r, 10));
    // configure(): new endpoint and a replacement fetch (new mTLS identity).
    c.cfg = { ...c.cfg, restAddress: 'http://other:8080/v2' };
    c._fetch = async (u: string) => {
      probed.push(`new:${u}`);
      return json({ nano: { falconPath: '/falcon' } });
    };
    release({});
    const s = await bounded(sel, 2000, 'Falcon transport selection');
    expect(s.kind).toBe('rest');
    expect(probed.filter((p) => p.includes('nano:8080'))).toEqual([]);
    closeFalconTransport(c);
  });
});
