import { describe, expect, it } from 'vitest';
import { wasPreSendError } from '../src/runtime/sendTracking';
import { TransportPool } from '../src/runtime/transportPool';

/** #1071 review round 12: shared abort reasons and asynchronous source cancellation. */

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('#1071 queued cancellation does not tag a shared abort reason', () => {
  it('rejects with a fresh per-attempt error; the shared reason is not marked unsent', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 10_000 });
    let resolveFirst!: (r: Response) => void;
    const f = pool.wrapFetch(() => new Promise<Response>((r) => (resolveFirst = r)), {
      yieldBeforeReuse: false,
    });
    const ac = new AbortController();
    const dispatched = f('http://example.com/a', { signal: ac.signal });
    dispatched.catch(() => {});
    const queued = f('http://example.com/b', { signal: ac.signal });
    queued.catch(() => {});
    await tick(5);
    const reason = new Error('shutdown');
    ac.abort(reason);
    const err = await queued.then(
      () => undefined,
      (e) => e
    );
    expect(err).not.toBe(reason);
    expect((err as Error).cause).toBe(reason);
    expect(wasPreSendError(err)).toBe(true);
    expect(wasPreSendError(reason)).toBe(false);
    resolveFirst(new Response(null, { status: 204 }));
  });
});

describe('#1071 asynchronous source cancellation holds the permit', () => {
  it('releases only after reader.cancel settles', async () => {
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
    await expect(f('http://example.com/b')).rejects.toThrow(/not admitted/);
    settleCancel();
    await cancelled;
    await tick(0);
    const second = await f('http://example.com/c');
    expect(second.status).toBe(200);
  });
});
