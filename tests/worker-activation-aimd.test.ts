import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { activationFloor } from '../src/runtime/contractKernel';
import { WorkerActivation } from '../src/runtime/workerActivation';

/**
 * Regression guard for the worker activation AIMD (contract kernel §2, camunda/orchestration-cluster-api-js#772).
 *
 * Camunda 8 returns 429/503 as a routine flow signal. A port that halves the activation
 * request size on every signal pins it at 1 and collapses throughput — the regression in
 * https://github.com/camunda/orchestration-cluster-api-csharp/pull/603, fixed in
 * https://github.com/camunda/orchestration-cluster-api-csharp/pull/614. With the tuned
 * kernel (https://github.com/camunda/orchestration-cluster-api-ada/pull/33) one
 * backpressure response in ten must keep the effective `maxJobsToActivate` useful, and the
 * LEGACY profile must never lower it.
 */

const CAPACITY = 32;
const ROUNDS = 300;

const okEmpty = () =>
  new Response(JSON.stringify({ jobs: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const unavailable = () =>
  new Response(
    JSON.stringify({ type: 'about:blank', title: 'RESOURCE_EXHAUSTED', status: 503, detail: 'x' }),
    { status: 503, headers: { 'Content-Type': 'application/problem+json' } }
  );

async function runActivations(opts: {
  profile?: string | undefined;
  failWhen: (call: number) => boolean;
}): Promise<number[]> {
  const requested: number[] = [];
  let calls = 0;
  const fetchMock = vi.fn(async (input: any, init?: any) => {
    const req = input instanceof Request ? input : undefined;
    const bodyText = req ? await req.clone().text() : String(init?.body ?? '');
    const url = req ? req.url : String(input);
    if (!url.includes('/jobs/activation')) return okEmpty();
    calls += 1;
    requested.push(JSON.parse(bodyText).maxJobsToActivate);
    return opts.failWhen(calls) ? unavailable() : okEmpty();
  });
  const client = createCamundaClient({
    config: {
      // One worker poll == one HTTP call, so every 503 reaches the worker.
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      ...(opts.profile ? { CAMUNDA_SDK_BACKPRESSURE_PROFILE: opts.profile } : {}),
    } as any,
    env: {},
    fetch: fetchMock as any,
    random: { next: () => 0 },
  });
  const worker = client.createJobWorker({
    jobType: 'aimd-regression',
    jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
    maxParallelJobs: CAPACITY,
    jobTimeoutMs: 1000,
    pollIntervalMs: 1,
    pollBackoffMinMs: 1,
    pollBackoffMaxMs: 1,
  });
  // Every activation 503 also reaches the HTTP gate, whose floor backoff spaces the polls, so
  // the loop is bounded by polls seen and not by a fixed stretch of time.
  for (let i = 0; i < ROUNDS * 20 && requested.length < ROUNDS; i++) {
    await vi.advanceTimersByTimeAsync(500);
  }
  worker.stop();
  expect(requested.length).toBeGreaterThanOrEqual(ROUNDS);
  return requested.slice(0, ROUNDS);
}

describe('worker activation AIMD under routine Camunda 8 backpressure', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  for (const profile of [undefined, 'BALANCED', 'CONSERVATIVE', 'AGGRESSIVE', 'LEGACY']) {
    it(`profile ${profile ?? '(default)'}: 1 in 10 activations answered 503 keeps the pre-PR request size (capacity)`, async () => {
      const requested = await runActivations({ profile, failWhen: (n) => n % 10 === 0 });
      expect(new Set(requested)).toEqual(new Set([CAPACITY]));
    });
    it(`profile ${profile ?? '(default)'}: sustained 503 never lowers the request size`, async () => {
      const requested = await runActivations({ profile, failWhen: () => true });
      expect(new Set(requested)).toEqual(new Set([CAPACITY]));
    });
  }
});

describe('WorkerActivation active (non observe-only) AIMD path', () => {
  const backpressure = Object.assign(new Error('503'), { status: 503 });

  it('1 in 10 activations answered 503: the request size stays at or above half capacity', () => {
    const a = new WorkerActivation({ capacity: CAPACITY, observeOnly: false });
    const sizes: number[] = [];
    for (let n = 1; n <= ROUNDS; n++) {
      sizes.push(a.nextBatchSize());
      if (n % 10 === 0) a.onActivationError(backpressure);
      else a.onActivationSuccess();
    }
    expect(sizes[0]).toBe(CAPACITY);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(CAPACITY / 2);
    const mean = sizes.reduce((x, y) => x + y, 0) / sizes.length;
    expect(mean).toBeGreaterThanOrEqual((CAPACITY * 3) / 4);
  });

  it('sustained 503: bottoms out at the floor max(1, capacity/4), never 1', () => {
    const a = new WorkerActivation({ capacity: CAPACITY, observeOnly: false });
    for (let n = 0; n < ROUNDS; n++) a.onActivationError(backpressure);
    expect(activationFloor(CAPACITY)).toBe(8);
    expect(a.nextBatchSize()).toBe(8);
  });
});

describe('WorkerActivation preserves configured capacity beyond the kernel slot bound', () => {
  for (const capacity of [10_000, 10_001, 20_001]) {
    it(`capacity ${capacity}: requests, reserves and releases the full configured capacity`, () => {
      const w = new WorkerActivation({ capacity, observeOnly: true });
      expect(w.capacity).toBe(capacity);
      expect(w.nextBatchSize()).toBe(capacity);
      w.onActivationError({ status: 503 });
      expect(w.nextBatchSize()).toBe(capacity);
      expect(w.reserve(capacity + 5)).toBe(capacity);
      expect(w.nextBatchSize()).toBe(0);
      // Re-poll only once a quarter of the capacity is free (kernel `shouldRepoll`).
      const quarter = Math.trunc(capacity / 4);
      expect(w.release(quarter - 1)).toBe(false);
      expect(w.nextBatchSize()).toBe(0);
      expect(w.release(1)).toBe(true);
      expect(w.nextBatchSize()).toBe(quarter);
      expect(w.release(capacity * 2)).toBe(false);
      expect(w.inFlight).toBe(0);
    });
  }
});
