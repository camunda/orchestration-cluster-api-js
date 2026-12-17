import { describe, expect, it } from 'vitest';
import { FALCON_RECONNECT_FLOOR_MS, falconReconnectDelayMs } from '../src/runtime/falcon/transport';

/**
 * Falcon reconnect backoff (issue #1038): no reconnect sooner than 250 ms after a lost link
 * (parity with the Ada kernel), jitter and exponential growth above the floor, capped at 2000 ms.
 */
describe('falcon reconnect backoff', () => {
  const at = (r: number) => ({ next: () => r });
  const extremes = [0, 1e-9, 0.5, 1 - 1e-12];

  it('never schedules a reconnect sooner than the 250 ms floor, for any attempt and draw', () => {
    expect(FALCON_RECONNECT_FLOOR_MS).toBe(250);
    for (let attempt = 0; attempt < 20; attempt++) {
      for (const r of extremes) {
        const d = falconReconnectDelayMs(attempt, at(r));
        expect(d).toBeGreaterThanOrEqual(250);
        expect(d).toBeLessThanOrEqual(2000);
      }
    }
  });

  it('bounds the first several attempts and grows to the 2000 ms cap', () => {
    const bounds: Array<[number, number]> = [
      [250, 500],
      [500, 1000],
      [1000, 2000],
      [1000, 2000],
      [1000, 2000],
    ];
    bounds.forEach(([lo, hi], attempt) => {
      expect(falconReconnectDelayMs(attempt, at(0))).toBe(lo);
      expect(falconReconnectDelayMs(attempt, at(1 - 1e-12))).toBeLessThanOrEqual(hi);
      expect(falconReconnectDelayMs(attempt, at(1 - 1e-12))).toBeGreaterThan(hi - 2);
    });
  });
});
