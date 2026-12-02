import { describe, expect, it } from 'vitest';
import { BackpressureManager } from '../src/runtime/backpressure';
import { MAX_GATE_DURATION_MS } from '../src/runtime/contractKernel';

function capture() {
  const warns: unknown[][] = [];
  const logger: any = { warn: (f: () => unknown[]) => warns.push(f()) };
  return { warns, logger };
}

describe('Backpressure gate durations beyond the kernel range', () => {
  for (const key of ['recoveryIntervalMs', 'decayQuietMs', 'unlimitedAfterHealthyMs'] as const) {
    it(`warns instead of silently shortening ${key}`, () => {
      const { warns, logger } = capture();
      new BackpressureManager({ logger, config: { [key]: MAX_GATE_DURATION_MS + 1 } } as any);
      expect(warns).toHaveLength(1);
      expect(warns[0][0]).toBe('backpressure.config.clamped');
      expect(warns[0][1]).toMatchObject({ key, effectiveMs: MAX_GATE_DURATION_MS });
    });
  }
  it('does not warn for in-range durations', () => {
    const { warns, logger } = capture();
    new BackpressureManager({
      logger,
      config: { unlimitedAfterHealthyMs: MAX_GATE_DURATION_MS },
    } as any);
    expect(warns).toHaveLength(0);
  });
});
