import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';

/**
 * A job that cannot be dispatched to a thread must be failed, not dropped (#622).
 *
 * `_serializeJob` round-trips the activated job through `JSON.parse(JSON.stringify(...))`,
 * which throws `RangeError: Maximum call stack size exceeded` on a sufficiently deeply
 * nested variable payload. `_dispatchToThread` was `async` and both of its call sites
 * invoked it without `await` or `.catch()`, so the throw became an unhandled rejection:
 * the job was never dispatched, never failed back to the broker, and its concurrency
 * permit was never released.
 *
 * The assertions target the dispatch path rather than that one depth, so any serialization
 * failure — or any other throw while handing a job to a thread — is covered.
 */

/** Nested past the depth at which JSON.stringify recurses out of stack on any runtime. */
function deeplyNested(depth = 60_000): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let cursor = root;
  for (let i = 0; i < depth; i++) {
    const next: Record<string, unknown> = {};
    cursor.nested = next;
    cursor = next;
  }
  return root;
}

function captureLog() {
  const events: any[] = [];
  const record =
    (level: string) =>
    (...args: any[]) => {
      events.push({ level, args: args.map((a) => (typeof a === 'function' ? a() : a)) });
    };
  const log: any = {
    level: () => 'trace',
    scope: () => log,
    silly: record('silly'),
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
  return { events, log };
}

function stubClient(log: any) {
  const failed: any[] = [];
  return {
    failed,
    client: {
      logger: () => log,
      failJob: async (req: any) => {
        failed.push(req);
        return {};
      },
      activateJobs: async () => ({ jobs: [] }),
      clock: { sleep: async () => undefined, now: () => Date.now() },
      random: { next: () => 0.5 },
    } as any,
  };
}

/** Pool stand-in that always has an idle thread, and records what reached `dispatch`. */
function stubPool(dispatchImpl?: () => void) {
  const dispatched: any[] = [];
  return {
    dispatched,
    pool: {
      ready: Promise.resolve(),
      size: 1,
      busyCount: 0,
      idleCount: 1,
      onThreadReady: undefined as undefined | (() => void),
      getIdleWorker: () => ({ id: 1 }),
      dispatch: (...args: any[]) => {
        dispatched.push(args);
        dispatchImpl?.();
      },
    } as any,
  };
}

function makeWorker(pool: any, client: any, maxParallelJobs = 2) {
  return new ThreadedJobWorker(client, pool, {
    jobType: 'dispatch-failure-test',
    handlerModule: '/dev/null',
    maxParallelJobs,
    pollIntervalMs: 10_000,
    autoStart: false,
  } as any) as any;
}

describe('ThreadedJobWorker dispatch failure handling', () => {
  let rejections: unknown[];
  let onRejection: (reason: unknown) => void;

  beforeEach(() => {
    rejections = [];
    onRejection = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
  });

  afterEach(() => {
    process.off('unhandledRejection', onRejection);
  });

  it('JSON.stringify still throws on a deeply nested payload (the premise of this test)', () => {
    expect(() => JSON.stringify(deeplyNested())).toThrow(RangeError);
  });

  it('fails the job and releases the permit when the payload cannot be serialized', async () => {
    const { events, log } = captureLog();
    const { client, failed } = stubClient(log);
    const { pool, dispatched } = stubPool();
    const worker = makeWorker(pool, client);

    // One permit taken, as `_poll` does for an activated batch.
    worker._activation.reserve(1);

    worker._handleJob({
      jobKey: '77',
      retries: 3,
      variables: deeplyNested(),
      customHeaders: {},
    });

    await vi.waitFor(() => expect(worker.activeJobs).toBe(0));

    expect(dispatched.length, 'an unserializable job must not reach a thread').toBe(0);
    expect(failed.length, 'the job must be failed through the normal failure path').toBe(1);
    expect(failed[0].jobKey).toBe('77');
    expect(failed[0].retries).toBe(2);
    expect(worker.activeJobs, 'the concurrency permit must be released').toBe(0);
    expect(rejections, 'dispatch must not raise an unhandled rejection').toEqual([]);

    // The failure is reported, and without any of the payload in it.
    const text = events
      .map((e) => `${e.level} ${e.args.map((a: any) => JSON.stringify(a)).join(' ')}`)
      .join('\n');
    expect(text).toMatch(/job\.(dispatch|serialize)\./);
    expect(text, 'variable content must not reach the log').not.toContain('nested');
    expect(
      JSON.stringify(failed[0].errorMessage),
      'variable content must not reach the failure message'
    ).not.toContain('nested');
  });

  it('fences the failure with the lease token when the job was leased', async () => {
    const { log } = captureLog();
    const { client, failed } = stubClient(log);
    const { pool } = stubPool();
    const worker = makeWorker(pool, client);
    worker._activation.reserve(1);

    worker._handleJob({
      jobKey: '78',
      retries: 1,
      jobLeaseToken: 'lease-abc',
      variables: deeplyNested(),
      customHeaders: {},
    });
    await vi.waitFor(() => expect(worker.activeJobs).toBe(0));

    expect(failed.length).toBe(1);
    expect(failed[0].jobLeaseToken).toBe('lease-abc');
    expect(worker.activeJobs).toBe(0);
  });

  it('releases the permit when the pool rejects asynchronously while dispatching', async () => {
    // ThreadPool.dispatch is `async`: postMessage failing to clone the payload rejects
    // rather than throwing, so a synchronous try/catch alone would never see it.
    const { log } = captureLog();
    const { client, failed } = stubClient(log);
    const pool = {
      ready: Promise.resolve(),
      size: 1,
      busyCount: 0,
      idleCount: 1,
      onThreadReady: undefined as undefined | (() => void),
      getIdleWorker: () => ({ id: 1 }),
      dispatch: async () => {
        throw new DOMException('could not be cloned', 'DataCloneError');
      },
    } as any;
    const worker = makeWorker(pool, client);
    worker._activation.reserve(1);

    worker._handleJob({ jobKey: '81', retries: 4, variables: { ok: true }, customHeaders: {} });
    await vi.waitFor(() => expect(worker.activeJobs).toBe(0));

    expect(failed.length, 'an async dispatch rejection must fail the job').toBe(1);
    expect(failed[0].retries).toBe(3);
    expect(worker.activeJobs, 'an async dispatch rejection must release the permit').toBe(0);
    expect(rejections, 'the rejection must not go unhandled').toEqual([]);
  });

  it('releases the permit exactly once when a callback and a rejection both fire', async () => {
    const { log } = captureLog();
    const { client, failed } = stubClient(log);
    const dispatches: Promise<void>[] = [];
    const pool = {
      ready: Promise.resolve(),
      size: 1,
      busyCount: 0,
      idleCount: 1,
      onThreadReady: undefined as undefined | (() => void),
      getIdleWorker: () => ({ id: 1 }),
      // Reports the job complete and *then* rejects, which must not double-release.
      dispatch: (_pw: any, _data: any, _mod: any, cbs: any) => {
        const p = (async () => {
          cbs.onComplete(undefined);
          throw new Error('late dispatch failure');
        })();
        dispatches.push(p);
        return p;
      },
    } as any;
    const worker = makeWorker(pool, client);
    worker._activation.reserve(2);

    worker._handleJob({ jobKey: '82', retries: 2, variables: { ok: true }, customHeaders: {} });
    // Deterministic signal: the dispatch promise has settled and the worker's rejection
    // handler (attached to that same promise) has run, so the late failure has been seen.
    await Promise.allSettled(dispatches);
    await Promise.resolve();

    expect(worker.activeJobs, 'the permit must be released exactly once').toBe(1);
    expect(failed.length, 'a completed job must not also be failed').toBe(0);
    expect(rejections).toEqual([]);
  });

  it('releases the permit when the pool itself throws while dispatching', async () => {
    const { log } = captureLog();
    const { client, failed } = stubClient(log);
    const { pool } = stubPool(() => {
      throw new Error('pool refused the job');
    });
    const worker = makeWorker(pool, client);
    worker._activation.reserve(1);

    worker._handleJob({ jobKey: '79', retries: 2, variables: { ok: true }, customHeaders: {} });
    await vi.waitFor(() => expect(worker.activeJobs).toBe(0));

    expect(failed.length, 'any dispatch failure must fail the job').toBe(1);
    expect(worker.activeJobs, 'any dispatch failure must release the permit').toBe(0);
    expect(rejections).toEqual([]);
  });

  // The failure classification must not read properties of the thrown value: job variables
  // are untrusted and a schema `toJSON()` can throw anything, including an object whose
  // `constructor.name` is payload content, or one whose `constructor` getter itself throws.
  it('logs no payload-derived text when serialization throws an arbitrary value', async () => {
    const MARKER = 'PAYLOAD-DERIVED-MARKER-ZQX7';
    const thrown = [
      { constructor: { name: MARKER } },
      Object.defineProperty({}, 'constructor', {
        get() {
          throw new Error(MARKER);
        },
      }),
      MARKER,
      null,
    ];
    for (const value of thrown) {
      const { events, log } = captureLog();
      const { client, failed } = stubClient(log);
      const { pool, dispatched } = stubPool();
      const worker = makeWorker(pool, client);
      worker._activation.reserve(1);

      worker._handleJob({
        jobKey: '90',
        retries: 3,
        variables: {
          toJSON() {
            throw value;
          },
        },
        customHeaders: {},
      });
      await vi.waitFor(() => expect(worker.activeJobs).toBe(0));

      expect(dispatched.length).toBe(0);
      expect(failed.length, 'the job must still be failed').toBe(1);
      const text = events
        .map((e) => `${e.level} ${e.args.map((a: any) => JSON.stringify(a)).join(' ')}`)
        .join('\n');
      expect(text, 'thrown-value content must not reach the log').not.toContain(MARKER);
      expect(JSON.stringify(failed[0].errorMessage)).not.toContain(MARKER);
    }
  });

  it('still dispatches a normal job', async () => {
    const { log } = captureLog();
    const { client, failed } = stubClient(log);
    const { pool, dispatched } = stubPool();
    const worker = makeWorker(pool, client);
    worker._activation.reserve(1);

    worker._handleJob({ jobKey: '80', retries: 2, variables: { a: 1 }, customHeaders: { h: 'x' } });

    expect(dispatched.length).toBe(1);
    expect(dispatched[0][1]).toMatchObject({ jobKey: '80', variables: { a: 1 } });
    expect(failed.length).toBe(0);
    expect(worker.activeJobs, 'a dispatched job keeps its permit until it completes').toBe(1);
  });
});

/**
 * #791: a handler that settled (with an error) must free its concurrency permit even while
 * the automatic failure (or a terminal command it queues behind) is still in flight over HTTP.
 * A stalled request must not block subsequent jobs at `maxParallelJobs: 1`.
 */
describe('ThreadedJobWorker releases the permit before terminal HTTP settles', () => {
  it('frees capacity while the automatic failJob is still pending', async () => {
    const { log } = captureLog();
    const { client } = stubClient(log);
    let calls = 0;
    let entered!: () => void;
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    client.failJob = () => {
      calls++;
      entered();
      return new Promise(() => {});
    };
    const { pool } = stubPool();
    const worker = makeWorker(pool, client);
    worker._activation.reserve(1);
    worker._failJobAndRelease(
      { jobKey: '91', retries: 3, variables: {}, customHeaders: {} },
      'boom'
    );
    await reached;
    expect(calls).toBe(1);
    expect(worker.activeJobs, 'a pending HTTP request must not hold the permit').toBe(0);
    expect(worker._backgroundSettlements.size, 'graceful stop still waits for it').toBeGreaterThan(
      0
    );
  });
});

/**
 * A dispatch that fails synchronously releases its permit and re-enters the queue drain.
 * Recursing once per queued job overflowed the stack on a large batch of undispatchable
 * jobs, leaving later jobs unfailed with their permits reserved.
 */
describe('ThreadedJobWorker drains a large undispatchable queue without recursion', () => {
  it('fails every queued job and releases every permit', async () => {
    const { log } = captureLog();
    // Quiet logger: the assertion is about recursion depth, not log content.
    for (const k of ['silly', 'trace', 'debug', 'info', 'warn', 'error']) log[k] = () => {};
    const { client, failed } = stubClient(log);
    const { pool } = stubPool();
    // Each recursive level spans several frames, so 5k queued jobs overflowed the stack before the fix.
    const n = 5_000;
    // Capacity n, so every queued job holds a real permit and the final count proves each was released.
    const worker = makeWorker(pool, client, n);
    expect(worker._activation.reserve(n)).toBe(n);
    expect(worker.activeJobs).toBe(n);
    const bad = {
      toJSON() {
        throw new TypeError('nope');
      },
    };
    for (let i = 0; i < n; i++) {
      worker._jobQueue.push({
        raw: { jobKey: String(i), retries: 1, variables: bad, customHeaders: {} },
      });
    }
    expect(() => worker._drainQueue()).not.toThrow();
    expect(worker._jobQueue.length).toBe(0);
    expect(worker.activeJobs).toBe(0);
    // Every automatic failJob is tracked as background work: wait for exactly that.
    while (worker._backgroundSettlements.size > 0) {
      await Promise.all([...worker._backgroundSettlements]);
    }
    expect(failed.length).toBe(n);
  }, 30_000);
});
