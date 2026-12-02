import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * The contract kernel models a bounded retry (attempts <= 100, delay floor/ceiling clamps).
 * The SDK's configured retry policy must still hold at the adapter boundary: budgets above
 * 100, exhaustion metadata at any budget, and the configured delay maximum / zero delay.
 */
function makeClient(
  cfg: { max: number; base: number; maxDelay: number },
  clock?: { now(): number; sleep(ms: number): Promise<void>; deadline(ms: number): any }
) {
  const calls = { n: 0 };
  const fetchMock = vi.fn(async () => {
    calls.n++;
    return new Response(JSON.stringify({ status: 503 }), {
      status: 503,
      headers: { 'Content-Type': 'application/problem+json' },
    });
  });
  const client = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: cfg.max,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: cfg.base,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: cfg.maxDelay,
      CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
    } as any,
    fetch: fetchMock as unknown as typeof fetch,
    ...(clock ? { clock } : {}),
  } as any);
  return { client, calls };
}

afterEach(() => vi.restoreAllMocks());

describe('job-command retry: configured policy survives the kernel boundary', () => {
  for (const max of [4, 99, 100, 101, 150]) {
    it(`budget ${max}: every attempt is sent and exhaustion is flagged`, async () => {
      const { client, calls } = makeClient({ max, base: 0, maxDelay: 0 });
      const e: any = await client.completeJob({ jobKey: '1' as any }).catch((x) => x);
      expect(calls.n).toBe(max);
      expect(e.retriesExhausted).toBe(true);
      expect(e.outcomeUnknown).toBeUndefined();
    });
  }

  it('the configured maximum delay caps the wait even when below the base delay', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    // Record the requested retry delays on an injected clock instead of timing wall-clock.
    const slept: number[] = [];
    const clock = {
      now: () => 0,
      sleep: async (ms: number) => {
        slept.push(ms);
        await Promise.resolve();
      },
      deadline: () => ({ signal: new AbortController().signal, dispose: () => {} }),
    };
    const { client, calls } = makeClient({ max: 3, base: 1000, maxDelay: 10 }, clock);
    await client.completeJob({ jobKey: '1' as any }).catch(() => {});
    expect(calls.n).toBe(3);
    expect(slept.length).toBeGreaterThanOrEqual(2);
    for (const ms of slept) expect(ms).toBeLessThanOrEqual(10);
  });
});

describe('unboundedRetryDelayMs (delays above the kernel bound)', () => {
  it('keeps the configured delay range instead of the kernel 600000 ms bound', async () => {
    const { unboundedRetryDelayMs } = await import('../src/runtime/retry');
    expect(unboundedRetryDelayMs(1, 900_000, 1_200_000)).toBe(900_000);
    expect(unboundedRetryDelayMs(2, 900_000, 1_200_000)).toBe(1_200_000);
    expect(unboundedRetryDelayMs(3, 700_000, 5_000_000)).toBe(2_800_000);
    expect(unboundedRetryDelayMs(1, 1_000_000, 10)).toBe(10);
    expect(unboundedRetryDelayMs(5, 1_000_000, 10)).toBe(10);
    expect(unboundedRetryDelayMs(1, 10, 1_000_000)).toBe(10);
    expect(unboundedRetryDelayMs(2, 10, 1_000_000)).toBe(20);
  });
});
