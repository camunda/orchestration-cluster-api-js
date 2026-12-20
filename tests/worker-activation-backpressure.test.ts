import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { isActivationBackpressure } from '../src/runtime/pollBackoff';

/**
 * Broker backpressure on activation (429, or 503 with problem title RESOURCE_EXHAUSTED) is not
 * a failed poll (Ada decision activate.backpressure-pacing, camunda/orchestration-cluster-api-ada#115):
 * it must not advance the poll error backoff, while network and 5xx failures still do.
 */

const problem = (status: number, title: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title, status, detail: title }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });

type Answer = () => Response;
const RE503: Answer = () => problem(503, 'RESOURCE_EXHAUSTED');
const TOO_MANY: Answer = () => problem(429, 'TOO_MANY_REQUESTS');
const UNAVAILABLE503: Answer = () => problem(503, 'SERVICE_UNAVAILABLE');
const INTERNAL500: Answer = () => problem(500, 'INTERNAL');
const NETWORK: Answer = () => {
  throw new TypeError('fetch failed');
};

describe('isActivationBackpressure', () => {
  it.each([
    [{ status: 429 }, true],
    [{ status: 503, title: 'RESOURCE_EXHAUSTED' }, true],
    [{ response: { status: 503, data: { title: 'RESOURCE_EXHAUSTED' } } }, true],
    [{ status: 503, title: 'SERVICE_UNAVAILABLE' }, false],
    [{ status: 503 }, false],
    [{ status: 500, title: 'RESOURCE_EXHAUSTED' }, false],
    [{ status: 502 }, false],
    [{ status: 401 }, false],
    [new TypeError('fetch failed'), false],
  ])('%j → %s', (err, expected) => {
    expect(isActivationBackpressure(err)).toBe(expected);
  });
});

describe('job worker activation backpressure', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['JobWorker', 'ThreadedJobWorker'] as const)(
    '%s holds the error streak on backpressure and still backs off on network / 5xx failures',
    async (kind) => {
      // Each answer is one poll; delays are the expected reschedule after it (rng 0 → cap/2).
      // Backpressure backs off on its own clock (Ada activate.backpressure-pacing, #117):
      // ceiling 500 ms doubling to pollBackoffMaxMs, wait in [ceiling/2, ceiling].
      const EMPTY: Answer = () =>
        new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      const script: Array<[Answer, number]> = [
        [RE503, 250], // backpressure ceiling 500, streak 0
        [RE503, 500], // ceiling 1000
        [TOO_MANY, 1000], // ceiling 2000
        [NETWORK, 500], // streak 1: cap 1000 → 500 (not 4000 — backpressure did not count)
        [INTERNAL500, 1000], // streak 2
        [RE503, 2000], // ceiling 4000: transient errors kept the backpressure clock; streak held at 2
        [UNAVAILABLE503, 2000], // streak 3: a non-backpressure 503 still counts
        [EMPTY, 1], // an empty activation resets both clocks
        [TOO_MANY, 250], // backpressure restarts from the 500 ms ceiling
        [NETWORK, 500], // and so did the error streak
      ];
      let i = 0;
      const fetchMock = vi.fn(async () => {
        const step = script[i];
        i += 1;
        // After the script, the broker is healthy and has no jobs.
        if (!step)
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        return step[0]();
      });
      const client = createCamundaClient({
        config: {
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
          CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
        },
        env: {},
        fetch: fetchMock as any,
        random: { next: () => 0 },
      });
      const errorSpy = vi.fn();
      const common = {
        jobType: 'backpressure-test',
        maxParallelJobs: 1,
        jobTimeoutMs: 1000,
        pollIntervalMs: 1,
        pollBackoffMinMs: 1000,
        pollBackoffMaxMs: 30_000,
      };
      const worker: any =
        kind === 'JobWorker'
          ? client.createJobWorker({
              ...common,
              jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
            })
          : client.createThreadedJobWorker({
              ...common,
              handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
              threadPoolSize: 1,
            });
      const scheduled: number[] = [];
      const origSchedule = (worker as any)._scheduleNext.bind(worker);
      (worker as any)._scheduleNext = (ms: number) => {
        scheduled.push(ms);
        return origSchedule(ms);
      };
      const log = (worker as any)._log;
      const origError = log.error.bind(log);
      log.error = (...args: unknown[]) => {
        errorSpy(args[0]);
        return origError(...args);
      };

      // The threaded start gate waits for asynchronous thread-pool init, which fake-timer
      // advancement does not drive; wait for it so polling has started before the clock moves.
      await worker.ready;
      await vi.advanceTimersByTimeAsync(0);
      for (const [, delay] of script) await vi.advanceTimersByTimeAsync(delay);
      worker.stop();
      client.stopAllWorkers();

      // The start gate schedules the first poll at 0 ms; drop it.
      if (scheduled[0] === 0) scheduled.shift();
      expect(scheduled.slice(0, script.length)).toEqual(script.map(([, d]) => d));
      // Backpressure never logs as activation.error; the four real failures do.
      expect(errorSpy.mock.calls.filter((c) => c[0] === 'activation.error')).toHaveLength(4);
    }
  );
});

describe('worker backpressureHoldMs adapter', () => {
  it('preserves poll intervals above the kernel 600,000 ms bound', async () => {
    const { backpressureHoldMs } = await import('../src/runtime/pollBackoff');
    expect(backpressureHoldMs(900_000)).toBe(900_000);
    expect(backpressureHoldMs(600_001)).toBe(600_001);
    expect(backpressureHoldMs(5)).toBe(100);
    expect(backpressureHoldMs(Number.NaN)).toBe(100);
    expect(backpressureHoldMs(1e12)).toBe(2_147_483_647);
  });
});

describe('nextBackpressureDelay', () => {
  it('starts at 500 ms, doubles to the error cap and draws over [ceiling/2, ceiling]', async () => {
    const { nextBackpressureDelay } = await import('../src/runtime/pollBackoff');
    const cfg = { pollIntervalMs: 0, pollBackoffMaxMs: 3_000 };
    let d = 0;
    const ceilings: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = nextBackpressureDelay(d, cfg, () => 0);
      d = r.ceilingMs;
      ceilings.push(d);
    }
    expect(ceilings).toEqual([500, 1000, 2000, 3000, 3000]);
    expect(nextBackpressureDelay(0, cfg, () => 0).delayMs).toBe(250);
    expect(nextBackpressureDelay(0, cfg, () => 1).delayMs).toBe(500);
    // Odd cap: jitter minimum is d - floor(d/2).
    expect(nextBackpressureDelay(0, { pollIntervalMs: 0, pollBackoffMaxMs: 301 }, () => 0)).toEqual(
      {
        ceilingMs: 301,
        delayMs: 151,
      }
    );
    // Floored at max(pollIntervalMs, 100), even above the cap.
    expect(nextBackpressureDelay(0, { pollIntervalMs: 0, pollBackoffMaxMs: 1 }, () => 1)).toEqual({
      ceilingMs: 1,
      delayMs: 100,
    });
    expect(
      nextBackpressureDelay(0, { pollIntervalMs: 800, pollBackoffMaxMs: 60_000 }, () => 0)
    ).toEqual({
      ceilingMs: 500,
      delayMs: 800,
    });
  });
});
