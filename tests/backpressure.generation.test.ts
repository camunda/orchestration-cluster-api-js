import { describe, expect, it } from 'vitest';
import { BackpressureManager } from '../src/runtime/backpressure';

function makeCapped(overrides: Record<string, unknown> = {}) {
  return new BackpressureManager({
    now: () => 0,
    sleep: async () => {
      throw new Error('test must not sleep');
    },
    config: {
      initialMaxConcurrency: 16,
      floorConcurrency: 1,
      reduceFactor: 0.7,
      severeReduceFactor: 0.5,
      recoveryIntervalMs: 1000,
      recoveryStep: 1,
      severeThreshold: 3,
      decayQuietMs: 2000,
      healthyRecoveryMultiplier: 1.5,
      unlimitedAfterHealthyMs: 30_000,
      maxWaiters: 100,
      ...overrides,
    },
  });
}

describe('Generation-tagged permits', () => {
  it('unlimited acquire does not increment occupancy and its release is a no-op after cap', async () => {
    const bp = new BackpressureManager({
      now: () => 0,
      sleep: async () => {},
      config: { initialMaxConcurrency: null },
    });
    const unlimited = await bp.acquirePermit();
    expect(unlimited.counted).toBe(false);
    expect(bp.getState().permitsCurrent).toBe(0);

    bp.recordBackpressure();
    expect(bp.getState().permitsMax).toBe(12);
    expect(bp.getState().permitsCurrent).toBe(0);

    const capped = await bp.acquirePermit();
    expect(capped.counted).toBe(true);
    expect(bp.getState().permitsCurrent).toBe(1);

    bp.release(unlimited);
    expect(bp.getState().permitsCurrent).toBe(1);

    bp.release(capped);
    expect(bp.getState().permitsCurrent).toBe(0);
  });

  it('releasing the same token twice does not steal an overlapping permit', async () => {
    const bp = makeCapped();
    bp.recordBackpressure();
    const a = await bp.acquirePermit();
    const b = await bp.acquirePermit();
    expect(bp.getState().permitsCurrent).toBe(2);

    bp.release(a);
    expect(bp.getState().permitsCurrent).toBe(1);
    bp.release(a);
    expect(bp.getState().permitsCurrent).toBe(1);

    bp.release(b);
    expect(bp.getState().permitsCurrent).toBe(0);
  });

  it('a pre-Unlimited token does not decrement the next capped epoch', async () => {
    let now = 0;
    const bp = new BackpressureManager({
      now: () => now,
      sleep: async () => {},
      config: {
        initialMaxConcurrency: null,
        decayQuietMs: 2000,
        recoveryIntervalMs: 1000,
        unlimitedAfterHealthyMs: 30_000,
        healthyRecoveryMultiplier: 1.5,
      },
    });
    bp.recordBackpressure();
    const old = await bp.acquirePermit();
    expect(old.counted).toBe(true);
    expect(bp.getState().permitsCurrent).toBe(1);

    now = 3000;
    bp.recordHealthyHint();
    now = 33_000;
    bp.recordHealthyHint();
    expect(bp.getState().permitsMax).toBeNull();
    expect(bp.getState().permitsCurrent).toBe(0);

    now = 34_000;
    bp.recordBackpressure();
    const next = await bp.acquirePermit();
    expect(next.counted).toBe(true);
    expect(bp.getState().permitsCurrent).toBe(1);

    bp.release(old);
    expect(bp.getState().permitsCurrent).toBe(1);

    bp.release(next);
    expect(bp.getState().permitsCurrent).toBe(0);
  });

  it('INITIAL_MAX=0 (CamundaCore initialMax || null) is unlimited until first 429, then bootstraps 16 and soft-scales to 12', async () => {
    // Mirrors camundaCore.ts: initialMax || null. 0 is the documented
    // unlimited-start sentinel; BALANCED's profile default of 16 stays pre-capped.
    // recordBackpressure() sets permitsMax=16 then scalePermits(0.7) → ceil(16×0.7)=12
    // in the same call (severity goes healthy → soft).
    const fromEnv = 0;
    const bp = new BackpressureManager({
      now: () => 0,
      sleep: async () => {},
      config: { initialMaxConcurrency: fromEnv || null },
    });
    expect(bp.getState().permitsMax).toBeNull();

    const first = await bp.acquirePermit();
    expect(first.counted).toBe(false);
    expect(bp.getState().permitsCurrent).toBe(0);

    bp.recordBackpressure();
    expect(bp.getState().permitsMax).toBe(12);
    expect(bp.getState().severity).toBe('soft');
  });

  it('legacy release() without a token still decrements (recovery / waiter drain)', async () => {
    const bp = makeCapped();
    bp.recordBackpressure();
    await bp.acquirePermit();
    expect(bp.getState().permitsCurrent).toBe(1);
    bp.release();
    expect(bp.getState().permitsCurrent).toBe(0);
  });

  it('stable/10 compat: acquire() resolves void and pairs with token-less release()', async () => {
    const bp = makeCapped();
    bp.recordBackpressure();
    const r = await bp.acquire();
    expect(r).toBeUndefined();
    expect(bp.getState().permitsCurrent).toBe(1);
    bp.release();
    expect(bp.getState().permitsCurrent).toBe(0);
  });
});

describe('Recovery preserves occupancy (cap growth admits waiters, never releases)', () => {
  function makeClocked() {
    const clock = { now: 0 };
    const bp = new BackpressureManager({
      now: () => clock.now,
      sleep: async () => {},
      config: {
        initialMaxConcurrency: 16,
        floorConcurrency: 1,
        reduceFactor: 0.7,
        recoveryIntervalMs: 1000,
        recoveryStep: 1,
        decayQuietMs: 2000,
        healthyRecoveryMultiplier: 1.5,
        unlimitedAfterHealthyMs: 30_000,
        maxWaiters: 100,
      },
    });
    return { bp, clock };
  }

  async function fill(bp: BackpressureManager) {
    const held = [];
    const max = bp.getState().permitsMax ?? 0;
    for (let i = 0; i < max; i++) held.push(await bp.acquirePermit());
    return held;
  }

  for (const withWaiter of [false, true]) {
    it(`additive recovery keeps live occupancy (${withWaiter ? 'with' : 'without'} a queued waiter)`, async () => {
      const { bp, clock } = makeClocked();
      bp.recordBackpressure();
      expect(bp.getState().permitsMax).toBe(12);
      const held = await fill(bp);
      const waiter = withWaiter ? bp.acquirePermit() : undefined;
      clock.now = 1000;
      bp.recordHealthyHint();
      const s = bp.getState();
      expect(s.severity).not.toBe('healthy');
      expect(s.permitsMax).toBe(13);
      expect(s.permitsCurrent).toBe(withWaiter ? 13 : 12);
      if (waiter) expect((await waiter).counted).toBe(true);
      for (const p of held) bp.release(p);
    });

    it(`multiplicative recovery keeps live occupancy (${withWaiter ? 'with' : 'without'} a queued waiter)`, async () => {
      const { bp, clock } = makeClocked();
      bp.recordBackpressure();
      clock.now = 3000;
      bp.recordHealthyHint();
      expect(bp.getState().severity).toBe('healthy');
      const max = bp.getState().permitsMax ?? 0;
      const held = await fill(bp);
      const waiter = withWaiter ? bp.acquirePermit() : undefined;
      clock.now = 4000;
      bp.recordHealthyHint();
      const s = bp.getState();
      expect(s.permitsMax).toBe(Math.ceil(max * 1.5));
      expect(s.permitsCurrent).toBe(withWaiter ? max + 1 : max);
      if (waiter) expect((await waiter).counted).toBe(true);
      for (const p of held) bp.release(p);
    });
  }

  it('waiters drained by the switch to Unlimited receive uncounted permits', async () => {
    const { bp, clock } = makeClocked();
    bp.recordBackpressure();
    clock.now = 3000;
    bp.recordHealthyHint();
    await fill(bp);
    const waiter = bp.acquirePermit();
    clock.now = 40_000;
    bp.recordHealthyHint();
    expect(bp.getState().permitsMax).toBeNull();
    const p = await waiter;
    expect(p.counted).toBe(false);
    bp.release(p);
    expect(bp.getState().permitsCurrent).toBe(0);
  });
});
