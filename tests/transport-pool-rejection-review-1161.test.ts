import { describe, expect, it } from 'vitest';
import type { Clock } from '../src/runtime/clock';
import { executeJobCommandWithRetry } from '../src/runtime/retry';

/**
 * PR review: a pool-rejected job command's retry must start before the job's deadline for
 * every command (including exempt completeJob and fenced lease-token commands), and the
 * configured maximum delay bounds the kernel's pool-rejection decision.
 */
const OPS = ['completeJob', 'failJob', 'throwJobError'] as const;
const poolErr = () => Object.assign(new Error('pool full'), { code: 'TRANSPORT_POOL_EXHAUSTED' });
const settings = { unfencedFailAndError: 'within-lease' as const, leaseMarginMs: 0 };

function clockWith(oversleep: number): Clock & { t: number } {
  const c: any = {
    t: 0,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms + oversleep;
    },
    timeout: () => new AbortController().signal,
  };
  return c;
}

describe('pool-rejected job command retries (review of #1161)', () => {
  for (const op of OPS) {
    for (const fencedToken of [undefined, 'tok']) {
      it(`${op}${fencedToken ? ' (fenced)' : ''}: an oversleeping backoff past the deadline sends nothing`, async () => {
        let calls = 0;
        const e: any = await executeJobCommandWithRetry(
          () => {
            calls++;
            return Promise.reject(poolErr());
          },
          {
            opId: op,
            body: { jobKey: '1', jobLeaseToken: fencedToken },
            settings,
            deadline: 1000,
          },
          { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 10 },
          { clock: clockWith(5000), random: { next: () => 0.5 } }
        ).catch((x) => x);
        expect(calls).toBe(1);
        expect(e.code).toBe('TRANSPORT_POOL_EXHAUSTED');
      });
    }

    it(`${op}: a base delay above the maximum is capped before the kernel decision`, async () => {
      let calls = 0;
      const r = await executeJobCommandWithRetry(
        () => (++calls === 1 ? Promise.reject(poolErr()) : Promise.resolve('ok')),
        { opId: op, body: { jobKey: '1' }, settings, deadline: 500 },
        { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 10 },
        { clock: clockWith(0), random: { next: () => 0 } }
      );
      expect(r).toBe('ok');
      expect(calls).toBe(2);
    });
  }
});
