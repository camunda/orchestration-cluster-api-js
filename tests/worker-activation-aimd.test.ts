import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { activationFloor } from '../src/runtime/contractKernel';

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
  profile?: string;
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
  for (let i = 0; i < ROUNDS * 20 && requested.length < ROUNDS; i++) {
    await vi.advanceTimersByTimeAsync(5);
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

  it('1 in 10 activations answered 503: the request size stays at or above half capacity', async () => {
    const requested = await runActivations({ failWhen: (n) => n % 10 === 0 });
    expect(requested[0]).toBe(CAPACITY);
    expect(Math.min(...requested)).toBeGreaterThanOrEqual(CAPACITY / 2);
    const mean = requested.reduce((a, b) => a + b, 0) / requested.length;
    expect(mean).toBeGreaterThanOrEqual((CAPACITY * 3) / 4);
  });

  it('sustained 503: the request size bottoms out at the activation floor max(1, capacity/4), never 1', async () => {
    const requested = await runActivations({ failWhen: () => true });
    const floor = activationFloor(CAPACITY);
    expect(floor).toBe(8);
    expect(Math.min(...requested)).toBe(floor);
    expect(requested.at(-1)).toBe(floor);
  });

  it('LEGACY profile is observe-only: backpressure never lowers the request size', async () => {
    const routine = await runActivations({
      profile: 'LEGACY',
      failWhen: (n) => n % 10 === 0,
    });
    expect(new Set(routine)).toEqual(new Set([CAPACITY]));
    const sustained = await runActivations({ profile: 'LEGACY', failWhen: () => true });
    expect(new Set(sustained)).toEqual(new Set([CAPACITY]));
  });
});
