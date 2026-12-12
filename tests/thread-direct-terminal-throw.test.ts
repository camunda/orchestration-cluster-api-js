import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ThreadPool } from '../src/runtime/threadPool';

/**
 * #791 real-thread regression: a handler that starts an un-awaited direct terminal call and
 * then throws must have its error reported, and its thread returned to the pool, while the
 * HTTP response is still gated — with and without a queued helper call ahead of it.
 * Reverting the catch path to wait for the call's settlement keeps the thread busy until the
 * gate opens, which this test detects. Needs the compiled `dist/threadWorkerEntry.js`.
 */

const handler = path.join(__dirname, 'fixtures/threaded-handler-direct-throw.js');
const quiet: any = {
  level: () => 'error',
  scope: () => quiet,
  silly: () => undefined,
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('threaded handler: direct terminal call then throw (#791)', () => {
  let pool: any;
  afterEach(() => {
    pool?.terminate();
    pool = undefined;
  });

  for (const helper of [false, true]) {
    it(`reports the error and frees the thread before the gated call settles${helper ? ' (queued helper)' : ''}`, async () => {
      const gate = deferred<object>();
      const reached = deferred();
      let gateOpened = false;
      const client: any = {
        logger: () => quiet,
        publishMessage: async () => ({}),
        completeJob: () => {
          reached.resolve();
          return gate.promise.then((v) => {
            gateOpened = true;
            return v;
          });
        },
        failJob: async () => ({}),
        clock: { sleep: async () => undefined, now: () => Date.now() },
        random: { next: () => 0.5 },
      };
      pool = new ThreadPool(client, 1);
      await pool.ready;
      while (pool.idleCount < pool.size) {
        const d = deferred();
        pool.onThreadReady = d.resolve;
        if (pool.idleCount >= pool.size) break;
        await d.promise;
      }
      const outcome = deferred<string>();
      const pw = pool.getIdleWorker();
      expect(pw).toBeDefined();
      await pool.dispatch(
        pw,
        { jobKey: '1', type: 't', retries: 3, variables: { helper }, customHeaders: {} },
        handler,
        {
          onComplete: (_a: any, handlerError: any) =>
            outcome.resolve(`complete:${handlerError ?? ''}`),
          onError: (err: Error) => outcome.resolve(`error:${err.message}`),
        }
      );
      await reached.promise;
      // Settles while the HTTP gate is still closed.
      expect(await outcome.promise).toMatch(/handler boom/);
      expect(gateOpened).toBe(false);
      expect(pool._pending.size).toBe(0);
      expect(pool.idleCount).toBe(1);
      gate.resolve({});
    });
  }
});
