import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeFalconTransport,
  restBase,
  selectWorkerTransport,
} from '../src/runtime/falcon/selection';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 12). */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

function client(cfg: { restAddress: string; exact?: boolean; auth: object; oauth?: object }) {
  return {
    getConfig: () => ({
      restAddress: cfg.restAddress,
      restAddressExact: cfg.exact,
      auth: cfg.auth,
      oauth: cfg.oauth,
      falcon: { transport: 'falcon' as const },
    }),
    getAuthHeaders: async () => ({}),
    logger: () => ({ scope: () => ({ warn() {}, info() {} }) }),
  };
}

async function select(c: ReturnType<typeof client>) {
  const s = selectWorkerTransport(c);
  (await FakeWebSocket.next()).serverSend({ type: 'welcome' });
  return (await s) as any;
}

describe('a credentials change at the same address opens a new socket', () => {
  it.each(['auth', 'oauth'] as const)('replacing %s reselects', async (field) => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const cfg = { restAddress: 'http://a/v2', auth: { strategy: 'BEARER' }, oauth: {} };
    const c = client(cfg);
    const a = await select(c);
    expect(await selectWorkerTransport(c)).toBe(await selectWorkerTransport(c));
    cfg[field] = { strategy: 'BASIC' }; // content change: identical values keep the socket (round 25)
    const b = await select(c);
    expect(b.transport).not.toBe(a.transport);
    closeFalconTransport(c);
    expect(a.transport.closed).toBe(true);
  });
});

describe('exact REST addresses keep their prefix', () => {
  it('restBase keeps /v2 when exact', () => {
    expect(restBase('https://g/proxy/v2', true)).toBe('https://g/proxy/v2');
    expect(restBase('https://g/proxy/v2/', false)).toBe('https://g/proxy');
  });

  it('the socket URL keeps an exact /v2 prefix, and toggling exact reselects', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const cfg = { restAddress: 'https://g/proxy/v2', exact: true, auth: {} };
    const c = client(cfg);
    const a = await select(c);
    expect(a.transport.url).toContain('/proxy/v2/falcon');
    cfg.exact = false;
    const b = await select(c);
    expect(b.transport.url).not.toContain('/v2/');
    closeFalconTransport(c);
  });
});
