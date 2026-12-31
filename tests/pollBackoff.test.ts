import { describe, expect, it } from 'vitest';
import {
  DEFAULT_POLL_BACKOFF_MAX_MS,
  DEFAULT_POLL_BACKOFF_MIN_MS,
  PollPacer,
  type PollPacerConfig,
} from '../src/runtime/pollBackoff';

// JobWorker, ThreadedJobWorker and the effect worker pace every poll through this adapter over
// the kernel's `pollStep`, so one unit test guards them all against drift.
describe('PollPacer', () => {
  const pacer = (over: Partial<PollPacerConfig> = {}, rng: () => number = () => 0) =>
    new PollPacer(
      { pollIntervalMs: 1, pollBackoffMinMs: 1000, pollBackoffMaxMs: 30_000, ...over },
      rng
    );
  const errors = (p: PollPacer, n: number, status?: number) =>
    Array.from({ length: n }, () => p.onError(status));

  it('doubles the error window up to the cap; rng 0 draws half of it', () => {
    expect(errors(pacer(), 8)).toEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000]);
  });

  it('draws the full window at rng 1', () => {
    expect(
      errors(
        pacer({}, () => 1),
        7
      )
    ).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('keeps every wait within its window for bad random sources', () => {
    for (const bad of [Number.NaN, -1, 2, Number.POSITIVE_INFINITY]) {
      const d = pacer({}, () => bad).onError();
      expect(d).toBeGreaterThanOrEqual(500);
      expect(d).toBeLessThanOrEqual(1000);
    }
  });

  it('a successful poll resets the backoff', () => {
    for (const jobs of [0, 5]) {
      const p = pacer();
      errors(p, 4);
      expect(p.streak).toBe(4);
      p.onActivated(jobs);
      expect(p.streak).toBe(0);
      expect(p.onError()).toBe(500);
    }
  });

  it('paces empty polls by the interval and polls again at once after jobs', () => {
    const p = pacer({ pollIntervalMs: 250 });
    expect(p.onActivated(0)).toBe(250);
    expect(p.onActivated(3)).toBe(0);
  });

  it('a 401/403 waits the poll interval and leaves the error streak alone', () => {
    for (const status of [401, 403]) {
      const p = pacer({ pollIntervalMs: 40 });
      errors(p, 2, 503);
      expect(p.onError(status)).toBe(40);
      expect(p.streak).toBe(2);
      expect(p.onError(503)).toBe(2000);
    }
  });

  it('floors every error wait at the poll interval', () => {
    expect(errors(pacer({ pollIntervalMs: 5000 }), 6)).toEqual([
      5000, 5000, 5000, 5000, 8000, 15_000,
    ]);
  });

  it('waits the poll interval when backoff is disabled', () => {
    for (const pollBackoffMinMs of [0, -1, Number.NaN]) {
      expect(errors(pacer({ pollIntervalMs: 7, pollBackoffMinMs }), 9)).toEqual(Array(9).fill(7));
    }
  });

  it('returns a safe integer timer delay for any configuration', () => {
    const odd = [Number.NaN, Number.POSITIVE_INFINITY, -3, 0, 4.7, 1000.5, 1e12, 1e21];
    for (const pollIntervalMs of odd)
      for (const pollBackoffMinMs of odd)
        for (const pollBackoffMaxMs of odd) {
          const p = pacer({ pollIntervalMs, pollBackoffMinMs, pollBackoffMaxMs }, () => 1);
          for (const d of [p.onActivated(0), ...errors(p, 20)]) {
            expect(Number.isInteger(d)).toBe(true);
            expect(d).toBeGreaterThanOrEqual(0);
            expect(d).toBeLessThanOrEqual(2_147_483_647);
          }
        }
  });

  it('defaults to Ada activate.error-backoff (2 s base / 60 s cap)', () => {
    expect(DEFAULT_POLL_BACKOFF_MIN_MS).toBe(2000);
    expect(DEFAULT_POLL_BACKOFF_MAX_MS).toBe(60_000);
  });
});
