import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * Verifies the JobWorker applies exponential backoff (not a flat 1ms retry) on
 * consecutive failed activation requests, and resets to the fast poll interval
 * after a successful poll. This is the fix for tight retry-loops during a
 * transient outage (connection refused / connect timeout / LAN blip).
 */

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('job worker activation backoff', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('backs off exponentially on failure then resets to pollIntervalMs on success', async () => {
    // A source that always draws 0 makes each backoff deterministic (== cap/2).
    const random = { next: () => 0 };

    let calls = 0;

    const fetchMock = vi.fn(async () => {
      calls += 1;
      // First two polls fail at the transport layer, then every poll succeeds
      // (fresh Response each time so its body is never re-read).
      if (calls <= 2)
        throw new Error(calls === 1 ? 'connect ECONNREFUSED' : 'UND_ERR_CONNECT_TIMEOUT');
      return jsonResponse({ jobs: [] });
    });

    // Disable the transport-layer retry (maxAttempts includes the first) so one
    // worker poll maps to exactly one fetch call — keeps the backoff schedule
    // deterministic and isolates the worker-level backoff under test.
    const client = createCamundaClient({
      config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1 },
      // Isolate from ambient CAMUNDA_WORKER_* env vars (e.g. startup jitter),
      // which hydrateConfig would otherwise pull from process.env and perturb
      // the deterministic timer schedule under test.
      env: {},
      fetch: fetchMock as any,
      random,
    });
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    const worker = client.createJobWorker({
      jobType: 'backoff-test',
      jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
      maxParallelJobs: 1,
      jobTimeoutMs: 1000,
      pollIntervalMs: 1,
      pollBackoffMinMs: 1000,
      pollBackoffMaxMs: 30_000,
    });

    // Flush the start gate (scheduleNext(0)) and let poll #1 fail.
    await vi.advanceTimersByTimeAsync(0);
    // Advance through the first backoff (attempt 1: cap 1000 → 500) into poll #2.
    await vi.advanceTimersByTimeAsync(500);
    // Advance through the second backoff (attempt 2: cap 2000 → 1000) into poll #3 (success).
    await vi.advanceTimersByTimeAsync(1000);
    // After success, the next poll is scheduled at pollIntervalMs (1ms).
    await vi.advanceTimersByTimeAsync(1);

    worker.stop();

    const delays = setTimeoutSpy.mock.calls.map((c) => c[1]);
    // The two escalating backoffs must be present, in order.
    expect(delays).toContain(500);
    expect(delays).toContain(1000);
    const firstBackoffIdx = delays.indexOf(500);
    const secondBackoffIdx = delays.indexOf(1000);
    expect(firstBackoffIdx).toBeLessThan(secondBackoffIdx);
    // A flat 1ms retry (the old buggy behaviour) must NOT have been used for a
    // failure: the *first* 1ms poll-interval reschedule must appear only AFTER
    // both failure backoffs, i.e. it is the post-success reset and no 1ms retry
    // ever leaked into the failure streak.
    const firstOneMsIdx = delays.indexOf(1);
    expect(firstOneMsIdx).toBeGreaterThan(secondBackoffIdx);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('falls back to pollIntervalMs on failure when backoff is disabled (pollBackoffMinMs=0)', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      // Every poll fails at the transport layer.
      throw new Error(calls === 1 ? 'connect ECONNREFUSED' : 'UND_ERR_CONNECT_TIMEOUT');
    });

    const client = createCamundaClient({
      config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1 },
      // Isolate from ambient CAMUNDA_WORKER_* env vars (e.g. startup jitter),
      // which hydrateConfig would otherwise pull from process.env and perturb
      // the deterministic timer schedule under test.
      env: {},
      fetch: fetchMock as any,
    });
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');

    const worker = client.createJobWorker({
      jobType: 'backoff-disabled-test',
      jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
      maxParallelJobs: 1,
      jobTimeoutMs: 1000,
      pollIntervalMs: 5,
      // Disabling backoff must NOT devolve into a 0ms tight retry loop; failures
      // should schedule at pollIntervalMs instead.
      pollBackoffMinMs: 0,
      pollBackoffMaxMs: 0,
    });

    await vi.advanceTimersByTimeAsync(0); // start gate + poll #1 (fails)
    await vi.advanceTimersByTimeAsync(5); // poll #2 (fails)
    await vi.advanceTimersByTimeAsync(5); // poll #3 (fails)

    worker.stop();

    const delays = setTimeoutSpy.mock.calls.map((c) => c[1]);
    // Only the initial start gate is permitted to schedule 0ms; every failure
    // reschedule must land on pollIntervalMs. Filtering the 0s out (as an
    // earlier revision did) would silently swallow a 0ms tight-loop regression
    // during the failure streak, so assert the start gate is the sole 0 and
    // that every subsequent reschedule is exactly pollIntervalMs.
    expect(delays[0]).toBe(0);
    const afterStartGate = delays.slice(1);
    expect(afterStartGate.length).toBeGreaterThan(0);
    expect(afterStartGate.every((d) => d === 5)).toBe(true);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

// The poll interval is the lower limit of the activation error backoff
// (contract: poll machine, case `floor-above-backoff`). Both workers share
// nextActivationRetryDelayMs, but each is exercised end to end here so a
// worker that stops using the shared helper is caught too.
describe('activation error backoff is floored at pollIntervalMs', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const kinds = ['JobWorker', 'ThreadedJobWorker'] as const;
  const cases = [
    // interval above the backoff: first retry waits the full interval.
    { name: 'interval above backoff', pollIntervalMs: 5000, expected: 5000 },
    // interval below the backoff: backoff (attempt 1, rng 0 → 500) wins.
    { name: 'interval below backoff', pollIntervalMs: 100, expected: 500 },
  ];

  for (const kind of kinds) {
    for (const c of cases) {
      it(`${kind}: ${c.name}`, async () => {
        const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
        const client = createCamundaClient({
          config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1 },
          env: {},
          fetch: fetchMock as any,
          random: { next: () => 0 },
        });
        const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
        const common = {
          jobType: `floor-${kind}`,
          maxParallelJobs: 1,
          jobTimeoutMs: 1000,
          pollIntervalMs: c.pollIntervalMs,
          pollBackoffMinMs: 1000,
          pollBackoffMaxMs: 30_000,
        };
        const worker =
          kind === 'JobWorker'
            ? client.createJobWorker({
                ...common,
                jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
              })
            : client.createThreadedJobWorker({
                ...common,
                handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
                threadPoolSize: 1,
              } as any);
        try {
          // Threaded workers gate the first poll on pool initialisation; await it
          // so the timer loop below never races loadWorkerThreads().
          if (kind === 'ThreadedJobWorker') await (worker as any).ready;
          for (let i = 0; i < 20 && fetchMock.mock.calls.length === 0; i++) {
            await vi.advanceTimersByTimeAsync(0);
          }
          await vi.advanceTimersByTimeAsync(0);
          expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
          const delays = setTimeoutSpy.mock.calls.map((x) => x[1]);
          expect(delays).toContain(c.expected);
          // The unfloored backoff (500) must not be used when the interval is larger.
          if (c.expected === 5000) expect(delays).not.toContain(500);
        } finally {
          await (worker as any).stop?.();
          // ThreadedJobWorker.stop() leaves the client-owned thread pool alive.
          await client.stopAllWorkers();
        }
      });
    }
  }
});
