import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _setTransportLoader,
  closeFalconTransport,
  selectWorkerTransport,
} from '../src/runtime/falcon/selection';

/** Falcon review fixes (PR 844, round 15): no socket after shutdown; custom TLS stays on REST. */

afterEach(() => _setTransportLoader());

function fakeClient(over: Record<string, unknown> = {}, fetchImpl?: any) {
  const cfg = { restAddress: 'http://a/v2', falcon: { transport: 'auto' }, ...over };
  return {
    getConfig: () => cfg,
    getAuthHeaders: async () => ({}),
    logger: () => ({ scope: () => ({ info() {}, warn() {}, debug() {} }) }),
    _fetch: fetchImpl,
  } as any;
}

describe('Falcon selection lifecycle and TLS', () => {
  it('does not open a socket when shutdown lands during the probe', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = async () => {
      await gate;
      return new Response(JSON.stringify({ nano: { falconPath: '/falcon' } }), { status: 200 });
    };
    const loader = vi.fn();
    _setTransportLoader(loader as any);
    const c = fakeClient({}, fetchImpl);
    const sel = selectWorkerTransport(c);
    closeFalconTransport(c);
    release();
    expect((await sel).kind).toBe('rest');
    expect(loader).not.toHaveBeenCalled();
  });

  it.each(['auto', 'falcon'])('never opens a socket with custom TLS (mode %s)', async (mode) => {
    const loader = vi.fn();
    _setTransportLoader(loader as any);
    const c = fakeClient({ falcon: { transport: mode }, mtls: { caPath: '/ca.pem' } });
    const sel = selectWorkerTransport(c);
    if (mode === 'falcon') await expect(sel).rejects.toThrow(/custom TLS/);
    else expect((await sel).kind).toBe('rest');
    expect(loader).not.toHaveBeenCalled();
    closeFalconTransport(c);
  });
});
