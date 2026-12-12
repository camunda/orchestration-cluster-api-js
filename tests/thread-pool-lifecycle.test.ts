import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ThreadPool } from '../src/runtime/threadPool';

/**
 * Real worker threads: a thread that throws or exits, and a pool shut down while dispatches
 * are in flight, must settle every pending dispatch and release its resources. Each test
 * waits on deterministic signals (the client call reaching the main thread, the dispatch's
 * own callbacks), never on wall-clock delays. Needs the compiled `dist/threadWorkerEntry.js`.
 */

const handler = path.join(__dirname, 'fixtures/threaded-handler-lifecycle.js');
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

function setup(size: number) {
  const reached: Array<() => void> = [];
  const waiters: Array<Promise<void>> = [];
  for (let i = 0; i < 8; i++) {
    const d = deferred();
    reached.push(d.resolve);
    waiters.push(d.promise);
  }
  let calls = 0;
  const client: any = {
    logger: () => quiet,
    // Never answers: the dispatch stays in flight until the thread or the pool goes away.
    publishMessage: () => {
      reached[calls++]?.();
      return new Promise(() => {});
    },
    failJob: async () => ({}),
    completeJob: async () => ({}),
    clock: { sleep: async () => undefined, now: () => Date.now() },
    random: { next: () => 0.5 },
  };
  const pool = new ThreadPool(client, size);
  return { pool, waiters };
}

function jobData(jobKey: string, variables: Record<string, unknown> = {}) {
  return { jobKey, type: 't', retries: 3, variables, customHeaders: {} };
}

/** Dispatch and return a promise of the dispatch's outcome (its callback, never a timeout). */
async function dispatch(pool: any, data: Record<string, unknown>) {
  const outcome = deferred<{ kind: 'complete' | 'error'; err?: Error }>();
  const pw = pool.getIdleWorker();
  expect(pw, 'an idle thread').toBeDefined();
  await pool.dispatch(pw, data, handler, {
    onComplete: () => outcome.resolve({ kind: 'complete' }),
    onError: (err: Error) => outcome.resolve({ kind: 'error', err }),
  });
  return { outcome: outcome.promise };
}

async function readyThreads(pool: any) {
  await pool.ready;
  while (pool.idleCount < pool.size) {
    const d = deferred();
    pool.onThreadReady = d.resolve;
    if (pool.idleCount >= pool.size) break;
    await d.promise;
  }
  pool.onThreadReady = undefined;
}

describe('ThreadPool lifecycle with real threads', () => {
  let pool: any;
  afterEach(() => {
    pool?.terminate();
    pool = undefined;
  });

  for (const [label, vars, pattern] of [
    ['the thread throws', { uncaught: true }, /Worker thread error: thread boom/],
    ['the thread exits', { exit: true }, /exited unexpectedly \(code 4\)/],
  ] as const) {
    it(`rejects the in-flight dispatch when ${label}`, async () => {
      const s = setup(1);
      pool = s.pool;
      await readyThreads(pool);
      const { outcome: settled } = await dispatch(pool, jobData('1', vars));
      const outcome = await settled;
      expect(outcome.kind).toBe('error');
      expect(outcome.err?.message).toMatch(pattern);
      // Released: nothing pending, the dead thread is out of dispatch.
      expect(pool._pending.size).toBe(0);
    });
  }

  it('settles every in-flight dispatch on terminate and leaks nothing', async () => {
    const s = setup(2);
    pool = s.pool;
    await readyThreads(pool);
    const a = await dispatch(pool, jobData('a'));
    const b = await dispatch(pool, jobData('b'));
    // Both handlers' client calls reached the main thread: both dispatches are in flight.
    await Promise.all(s.waiters.slice(0, 2));
    expect(pool._pending.size).toBe(2);
    pool.terminate();
    const outcomes = await Promise.all([a.outcome, b.outcome]);
    for (const o of outcomes) {
      expect(o.kind).toBe('error');
      expect(o.err?.message).toMatch(/Thread pool terminated/);
    }
    expect(pool._pending.size).toBe(0);
    expect(pool.size).toBe(0);
  });
});
