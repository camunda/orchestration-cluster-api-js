import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';
import { ThreadPool } from '../src/runtime/threadPool';

/**
 * A dead worker thread must not strand queued tasks or their permits (#769).
 *
 * When a thread dies it must leave dispatch at once: a caller still holding its
 * `PoolWorker` (picked as idle before the death was observed) must get a dispatch
 * failure instead of posting into a dead thread, where the task would wait forever
 * with its concurrency permit held. The task the thread was running is failed, and the
 * jobs queued behind it are dispatched to live threads, so every permit is released.
 *
 * Needs the compiled `dist/threadWorkerEntry.js` like the other threaded tests.
 */

const dieHandler = path.join(__dirname, 'fixtures/threaded-handler-die.js');

function stubClient() {
  const failed: any[] = [];
  const completed: any[] = [];
  const log: any = {
    level: () => 'error',
    scope: () => log,
    silly: () => undefined,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return {
    failed,
    completed,
    client: {
      logger: () => log,
      failJob: async (req: any) => {
        failed.push(req);
        return {};
      },
      completeJob: async (req: any) => {
        completed.push(req);
        return {};
      },
      activateJobs: async () => ({ jobs: [] }),
      clock: { sleep: async () => undefined, now: () => Date.now() },
      random: { next: () => 0.5 },
    } as any,
  };
}

function job(jobKey: string, variables: Record<string, unknown> = {}) {
  return {
    jobKey,
    type: 'dead-thread-test',
    processInstanceKey: 'pi',
    processDefinitionKey: 'pd',
    bpmnProcessId: 'p',
    processDefinitionVersion: 1,
    elementId: 'e',
    elementInstanceKey: 'ei',
    retries: 3,
    deadline: new Date(Date.now() + 30_000).toISOString(),
    variables,
    customHeaders: {},
    worker: 'w',
    tenantId: '<default>',
  };
}

async function waitAllReady(pool: any) {
  await pool.ready;
  await vi.waitFor(() => expect(pool.idleCount).toBe(pool.size), { timeout: 10_000 });
}

describe('ThreadPool: a dead thread strands nothing', () => {
  let pool: ThreadPool | undefined;

  afterEach(() => {
    pool?.terminate();
    pool = undefined;
  });

  it('refuses dispatch to a thread that has died, leaving nothing pending', async () => {
    const { client } = stubClient();
    pool = new ThreadPool(client, 1);
    const p: any = pool;
    await waitAllReady(p);

    // A caller picks the idle thread, then the thread dies before it dispatches.
    const stale = p.getIdleWorker();
    const exited = new Promise<void>((resolve) => stale.worker.on('exit', () => resolve()));
    await stale.worker.terminate();
    await exited;

    expect(p.getIdleWorker(), 'a dead thread must leave dispatch').not.toBe(stale);

    const onComplete = vi.fn();
    const onError = vi.fn();
    await expect(p.dispatch(stale, job('1'), dieHandler, { onComplete, onError })).rejects.toThrow(
      /dead|exited|not part of the pool/i
    );
    expect(p._pending.size, 'no task may be left pending on a dead thread').toBe(0);
    expect(stale.busy).toBe(false);
  });

  it('fails the running task and runs the queued ones when a thread dies', async () => {
    const { client, failed, completed } = stubClient();
    pool = new ThreadPool(client, 1);
    await waitAllReady(pool);
    const worker = new ThreadedJobWorker(client, pool, {
      jobType: 'dead-thread-test',
      handlerModule: dieHandler,
      maxParallelJobs: 3,
      pollIntervalMs: 10_000,
      autoStart: false,
    } as any) as any;

    // Three permits taken, as `_poll` does for an activated batch: the first job kills
    // the only thread; the other two are queued behind it.
    worker._activation.reserve(3);
    worker._handleJob(job('die', { die: true }));
    worker._handleJob(job('a'));
    worker._handleJob(job('b'));

    await vi.waitFor(() => expect(worker.activeJobs).toBe(0), { timeout: 10_000 });
    expect(failed.map((f) => f.jobKey)).toEqual(['die']);
    expect(completed.map((c) => c.jobKey).sort()).toEqual(['a', 'b']);
    expect(worker._jobQueue.length, 'no job may stay queued').toBe(0);
    expect((pool as any)._pending.size).toBe(0);
    worker.stop?.();
  });
});

describe('ThreadPool: a failed respawn is retried', () => {
  let pool: ThreadPool | undefined;

  afterEach(() => {
    pool?.terminate();
    pool = undefined;
  });

  it('recovers a one-thread pool whose first respawn attempts throw, and runs queued jobs', async () => {
    const { client, failed, completed } = stubClient();
    pool = new ThreadPool(client, 1);
    const p: any = pool;
    await waitAllReady(p);
    const realSpawn = p._spawnWorker.bind(p);
    let failures = 2;
    p._spawnWorker = () => {
      if (failures > 0) {
        failures--;
        throw new Error('spawn failed');
      }
      return realSpawn();
    };
    const worker = new ThreadedJobWorker(client, pool, {
      jobType: 'dead-thread-test',
      handlerModule: dieHandler,
      maxParallelJobs: 2,
      pollIntervalMs: 10_000,
      autoStart: false,
    } as any) as any;

    worker._activation.reserve(2);
    worker._handleJob(job('die', { die: true }));
    worker._handleJob(job('a'));

    await vi.waitFor(() => expect(worker.activeJobs).toBe(0), { timeout: 10_000 });
    expect(failures, 'every failing spawn attempt was retried').toBe(0);
    expect(failed.map((f) => f.jobKey)).toEqual(['die']);
    expect(completed.map((c) => c.jobKey)).toEqual(['a']);
    expect(pool.size).toBe(1);
    worker.stop?.();
  });
});
