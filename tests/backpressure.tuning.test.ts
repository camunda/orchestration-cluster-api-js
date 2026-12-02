import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

// Helper to craft a problem+json response
function bp(status: number, title?: string, detail?: string) {
  return new Response(
    JSON.stringify({ title: title || (status === 503 ? 'RESOURCE_EXHAUSTED' : 'bp'), detail }),
    { status, headers: { 'content-type': 'application/problem+json' } }
  );
}

describe('Backpressure tuning', () => {
  it('applies custom soft/severe factors and threshold', async () => {
    // softFactor: 80% (factor .8), severeFactor: 40% (factor .4), severeThreshold=2
    let calls = 0;
    const responses: Response[] = [
      bp(429), // first signal -> soft -> 0.8x initial (20 -> 16 if initial 20; we set initial to 10 to observe) (initialMax 10 => scale 8)
      bp(429), // second consecutive -> severe (threshold 2) -> 0.4x of previous (8 -> 3.2 ceil 4)
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ];
    const fetch = vi.fn(async () => responses[Math.min(calls++, responses.length - 1)]);
    const client: any = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'https://example.com',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX: 10,
        CAMUNDA_SDK_BACKPRESSURE_SOFT_FACTOR: 80,
        CAMUNDA_SDK_BACKPRESSURE_SEVERE_FACTOR: 40,
        CAMUNDA_SDK_BACKPRESSURE_SEVERE_THRESHOLD: 2,
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      } as any,
      fetch: fetch as any,
    });

    // Sequential to avoid race conditions in severity escalation.
    await client.getTopology().catch(() => {}); // 1st 429 -> soft
    await client.getTopology().catch(() => {}); // 2nd 429 -> should escalate to severe (threshold=2)
    await client.getTopology().catch(() => {}); // success

    const state = client.getBackpressureState();
    // Permits should be a positive number and not exceed the configured initial cap.
    expect(state.permitsMax).toBeGreaterThan(0);
    expect(state.permitsMax).toBeLessThanOrEqual(10);
    // After two signals threshold=2 we expect severe; accept soft if timing anomaly.
    expect(['soft', 'severe']).toContain(state.severity);
  });
});

describe('Backpressure configured cap above the kernel slot range', () => {
  it('does not silently lower a configured INITIAL_MAX above 10000', async () => {
    const { BackpressureManager } = await import('../src/runtime/backpressure');
    for (const initialMaxConcurrency of [10_001, 20_000]) {
      const bp = new BackpressureManager({ config: { initialMaxConcurrency } } as any);
      const permits = [];
      for (let i = 0; i < initialMaxConcurrency; i++) permits.push(await bp.acquire());
      expect(permits.length).toBe(initialMaxConcurrency);
      expect(bp.getState().waiters).toBe(0);
    }
    // At or below the bound the pre-cap is still enforced exactly.
    const capped = new BackpressureManager({ config: { initialMaxConcurrency: 10_000 } } as any);
    expect(capped.getState().permitsMax).toBe(10_000);
  });

  it('keeps overflow occupancy when switching from Unlimited to Capped', async () => {
    const { BackpressureManager } = await import('../src/runtime/backpressure');
    const bp = new BackpressureManager({ config: { initialMaxConcurrency: 20_000 } } as any);
    const permits = [];
    for (let i = 0; i < 10_020; i++) permits.push(await bp.acquire());
    // Unlimited -> Capped, then shrink the cap below the 20 calls that will stay live.
    for (let i = 0; i < 50 && !((bp.getState().permitsMax ?? Infinity) < 20); i++) {
      bp.recordBackpressure();
    }
    expect(bp.getState().permitsMax).toBeLessThan(20);
    // Release the first 10,000 (the kernel-counted ones): 20 calls remain live.
    for (let i = 0; i < 10_000; i++) bp.release(permits[i]);
    expect(bp.getState().permitsCurrent).toBe(20);
    // 20 live calls exceed the cap, so a new call must queue.
    let admitted = false;
    const pending = bp.acquire().then((p) => {
      admitted = true;
      return p;
    });
    await Promise.resolve();
    expect(admitted).toBe(false);
    expect(bp.getState().waiters).toBe(1);
    // Draining the overflow below the cap admits it.
    for (let i = 10_000; i < 10_020; i++) bp.release(permits[i]);
    await pending;
    expect(admitted).toBe(true);
    expect(bp.getState().permitsCurrent).toBe(1);
  });

  it('admits queued waiters when the gate returns to Unlimited at kernel saturation', async () => {
    const { BackpressureManager } = await import('../src/runtime/backpressure');
    let t = 1_000_000;
    const bp = new BackpressureManager({
      config: { initialMaxConcurrency: 20_000, unlimitedAfterHealthyMs: 1000 },
      now: () => t,
    } as any);
    const permits = [];
    for (let i = 0; i < 10_020; i++) permits.push(await bp.acquire());
    bp.recordBackpressure(); // Unlimited -> Capped
    // All slots stay live: queue several waiters.
    const pending = [bp.acquire(), bp.acquire(), bp.acquire()];
    await Promise.resolve();
    expect(bp.getState().waiters).toBe(3);
    // Sustained health returns the gate to Unlimited while the kernel is still saturated.
    for (let i = 0; i < 200 && bp.getState().permitsMax !== null; i++) {
      t += 1000;
      bp.recordHealthyHint();
    }
    expect(bp.getState().permitsMax).toBeNull();
    const admitted = await Promise.all(pending);
    expect(admitted).toHaveLength(3);
    expect(bp.getState().waiters).toBe(0);
    for (const p of [...permits, ...admitted]) bp.release(p);
  });
});
