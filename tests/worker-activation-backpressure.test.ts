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
      const script: Array<[Answer, number]> = [
        [RE503, 100], // backpressure: hold max(pollIntervalMs, 100), streak 0
        [RE503, 100],
        [TOO_MANY, 100],
        [NETWORK, 500], // streak 1: cap 1000 → 500 (not 4000 — backpressure did not count)
        [INTERNAL500, 1000], // streak 2
        [RE503, 100], // streak held at 2
        [UNAVAILABLE503, 2000], // streak 3: a non-backpressure 503 still counts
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
      // Backpressure never logs as activation.error; the three real failures do.
      expect(errorSpy.mock.calls.filter((c) => c[0] === 'activation.error')).toHaveLength(3);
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
