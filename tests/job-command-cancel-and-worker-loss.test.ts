import { describe, expect, it } from 'vitest';
import { executeJobCommandWithRetry } from '../src/runtime/retry';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';

/**
 * A cancelled job-command retry must never be sent, and stopping a worker must release the
 * concurrency permits of jobs still queued for a thread. Both are deterministic: the clock's
 * sleep is the backoff, and the pool stub never has an idle thread.
 */

const log: any = {
  level: () => 'trace',
  scope: () => log,
  silly() {},
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe('job-command retry cancellation', () => {
  for (const opId of ['completeJob', 'failJob', 'throwJobError']) {
    for (const fenced of [true, false]) {
      for (const status of [503, 429]) {
        it(`${opId} (${fenced ? 'fenced' : 'unfenced'}): a cancel during the backoff after ${status} sends no retry`, async () => {
          const ac = new AbortController();
          let attempts = 0;
          const err: any = await executeJobCommandWithRetry(
            async () => {
              attempts++;
              throw Object.assign(new Error('busy'), { status });
            },
            {
              opId,
              body: { jobKey: '1', ...(fenced ? { jobLeaseToken: 't' } : {}) },
              signal: ac.signal,
              settings: { unfencedFailAndError: 'off', leaseMarginMs: 2000 },
            },
            { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 },
            {
              clock: { now: () => 0, sleep: async () => ac.abort() } as any,
              random: { next: () => 0 },
            }
          ).catch((e: any) => e);
          expect(attempts).toBe(1);
          expect(err.status).toBe(status);
          expect(err.attempts).toBe(1);
        });
      }
    }
  }
});

function stubPool() {
  return {
    ready: Promise.resolve(),
    size: 1,
    busyCount: 1,
    idleCount: 0,
    onThreadReady: undefined as undefined | (() => void),
    getIdleWorker: () => undefined,
    dispatch: () => {
      throw new Error('no thread should receive a job');
    },
  } as any;
}

function makeWorker() {
  const failed: any[] = [];
  const client: any = {
    logger: () => log,
    failJob: async (r: any) => failed.push(r),
    activateJobs: async () => ({ jobs: [] }),
    clock: { sleep: async () => undefined, now: () => Date.now() },
    random: { next: () => 0.5 },
  };
  const worker: any = new ThreadedJobWorker(client, stubPool(), {
    jobType: 'loss-test',
    handlerModule: '/dev/null',
    maxParallelJobs: 3,
    pollIntervalMs: 10_000,
    autoStart: false,
  } as any);
  return { worker, failed };
}

describe('ThreadedJobWorker stop with queued jobs', () => {
  for (const how of ['stop', 'drain-after-stop'] as const) {
    it(`releases every queued job's permit (${how})`, () => {
      const { worker } = makeWorker();
      worker._activation.reserve(3);
      for (const k of ['1', '2', '3']) {
        worker._handleJob({ jobKey: k, retries: 1, variables: {}, customHeaders: {} });
      }
      expect(worker._jobQueue.length).toBe(3);
      if (how === 'stop') {
        worker.stop();
      } else {
        worker._activation.stop();
        worker._hardStopped = true;
        worker._drainQueue();
      }
      expect(worker._jobQueue.length).toBe(0);
      expect(worker.activeJobs).toBe(0);
    });
  }

  it('graceful stop keeps dispatching queued jobs to threads that become idle', async () => {
    const { worker } = makeWorker();
    worker._activation.reserve(2);
    for (const k of ['1', '2']) {
      worker._handleJob({ jobKey: k, retries: 1, variables: {}, customHeaders: {} });
    }
    expect(worker._jobQueue.length).toBe(2);
    const dispatched: string[] = [];
    worker._pool.getIdleWorker = () => ({});
    worker._dispatchToThread = (_t: any, raw: any) => {
      dispatched.push(raw.jobKey);
      setTimeout(() => worker._decrementOnce(), 5);
    };
    const pending = worker.stopGracefully({ waitUpToMs: 2000, checkIntervalMs: 1 });
    worker._drainQueue(); // a thread became idle after polling halted
    const result = await pending;
    expect(dispatched).toEqual(['1', '2']);
    expect(result).toEqual({ remainingJobs: 0, timedOut: false });
  });

  it('graceful stop releases still-queued permits only once it times out', async () => {
    const { worker } = makeWorker();
    worker._activation.reserve(2);
    for (const k of ['1', '2']) {
      worker._handleJob({ jobKey: k, retries: 1, variables: {}, customHeaders: {} });
    }
    const result = await worker.stopGracefully({ waitUpToMs: 20, checkIntervalMs: 1 });
    expect(result).toEqual({ remainingJobs: 2, timedOut: true });
    expect(worker._jobQueue.length).toBe(0);
    expect(worker.activeJobs).toBe(0);
  });

  it('releases the permit when preparing a job throws', async () => {
    const { worker, failed } = makeWorker();
    worker._cfg.validateSchemas = true;
    worker._cfg.inputSchema = {
      safeParse: () => {
        throw new Error('schema exploded');
      },
    };
    worker._activation.reserve(1);
    worker._handleJob({ jobKey: '9', retries: 1, variables: {}, customHeaders: {} });
    await new Promise((r) => setTimeout(r, 0));
    expect(failed.length).toBe(1);
    expect(worker.activeJobs).toBe(0);
  });
});
