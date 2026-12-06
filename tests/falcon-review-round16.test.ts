import { describe, expect, it, vi } from 'vitest';
import { FalconTransport } from '../src/runtime/falcon/transport';

/** Falcon review fixes (PR 844, round 16): no socket is constructed after close() during auth. */

describe('Falcon transport shutdown during connect', () => {
  it('constructs no socket when close() lands during the auth-header lookup', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctor = vi.fn();
    const WS = function (this: any, ...args: any[]) {
      ctor(...args);
    } as any;
    const t = new FalconTransport({
      url: 'ws://a/falcon',
      WebSocket: WS,
      headers: async () => {
        await gate;
        return { authorization: 'Bearer x' };
      },
    });
    const p = t.connect();
    t.close();
    release();
    await expect(p).rejects.toThrow(/closed/);
    expect(ctor).not.toHaveBeenCalled();
  });
});
