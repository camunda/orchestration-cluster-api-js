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
  // Contract (camunda/orchestration-cluster-api-ada spec/README.md item 6): live calls are
  // not forgotten. An Unlimited acquire is counted in `carried` and keeps counting against
  // the cap after the gate leaves Unlimited; its release drains `carried` only.
  it('an Unlimited acquire is carried into the capped epoch and its release drains only carried', async () => {
    const bp = new BackpressureManager({
      now: () => 0,
      sleep: async () => {},
      config: { initialMaxConcurrency: null },
    });
    const unlimited = await bp.acquire();
    expect(unlimited.counted).toBe(true);
    expect(bp.getState().permitsMax).toBeNull();
    expect(bp.getState().permitsCurrent).toBe(0);

    bp.recordBackpressure();
    expect(bp.getState().permitsMax).toBe(12);
    expect(bp.getState().permitsCurrent).toBe(1);

    const capped = await bp.acquire();
    expect(capped.counted).toBe(true);
    expect(capped.generation).toBe(unlimited.generation + 1);
    expect(bp.getState().permitsCurrent).toBe(2);

    bp.release(unlimited);
    expect(unlimited.counted).toBe(false);
    expect(bp.getState().permitsCurrent).toBe(1);
    bp.release(unlimited); // second release of the same token is a no-op
    expect(bp.getState().permitsCurrent).toBe(1);

    bp.release(capped);
    expect(bp.getState().permitsCurrent).toBe(0);
  });

  it('releasing the same token twice does not steal an overlapping permit', async () => {
    const bp = makeCapped();
    bp.recordBackpressure();
    const a = await bp.acquire();
    const b = await bp.acquire();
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
    const old = await bp.acquire();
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
    const next = await bp.acquire();
    expect(next.counted).toBe(true);
    // `old` is still live: it was carried across both epochs.
    expect(bp.getState().permitsCurrent).toBe(2);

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

    const first = await bp.acquire();
    expect(first.counted).toBe(true); // counted in kernel `carried`
    expect(bp.getState().permitsCurrent).toBe(0);

    bp.recordBackpressure();
    expect(bp.getState().permitsMax).toBe(12);
    expect(bp.getState().severity).toBe('soft');
  });

  it('release() without a token is a no-op (the kernel only releases the token it issued)', async () => {
    const bp = makeCapped();
    bp.recordBackpressure();
    await bp.acquire();
    expect(bp.getState().permitsCurrent).toBe(1);
    bp.release();
    expect(bp.getState().permitsCurrent).toBe(1);
  });
});
