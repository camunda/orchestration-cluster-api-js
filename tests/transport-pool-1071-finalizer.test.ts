import { describe, expect, it, vi } from 'vitest';

/** #1071: a finalizer firing while a caller's body.cancel() is pending must not free the permit early. */

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('#1071 finalizer reuses a pending cancellation', () => {
  it('holds the permit until the first cancellation settles', async () => {
    const finalizers: Array<() => void> = [];
    vi.resetModules();
    vi.stubGlobal(
      'FinalizationRegistry',
      class {
        constructor(private cb: (v: () => void) => void) {}
        register(_t: object, held: () => void) {
          finalizers.push(() => this.cb(held));
        }
        unregister() {
          return false;
        }
      }
    );
    try {
      const { TransportPool } = await import('../src/runtime/transportPool');
      const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
      let settleCancel!: () => void;
      const f = pool.wrapFetch(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                return new Promise(() => {});
              },
              cancel() {
                return new Promise<void>((r) => (settleCancel = r));
              },
            }),
            { status: 200 }
          ),
        { yieldBeforeReuse: false }
      );
      const res = await f('http://example.com/a');
      const cancelled = res.body!.cancel();
      await tick(5);
      // The caller dropped the response: its finalizer runs while the cancel is pending.
      for (const fin of finalizers) fin();
      await tick(5);
      await expect(f('http://example.com/b')).rejects.toThrow(/not admitted/);
      settleCancel();
      await cancelled;
      await tick(0);
      expect((await f('http://example.com/c')).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
