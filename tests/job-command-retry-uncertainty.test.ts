import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { installClientCallHandler } from '../src/runtime/clientProxy';
import type { Clock } from '../src/runtime/clock';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';
import { executeJobCommandWithRetry } from '../src/runtime/retry';

/**
 * #749 review — an unknown outcome on ANY attempt of a job command must survive every later
 * step: a later not-applied (429/503) attempt, cancellation during backoff, an immutable
 * error object, the thread boundary, and a backoff that outlasts the lease cutoff.
 * Asserted for every job command (the defect class).
 */

const OPS = ['completeJob', 'failJob', 'throwJobError'] as const;
const statusErr = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

function fakeClock(start = 0): Clock & { t: number } {
  const c: any = {
    t: start,
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms;
    },
    timeout: () => new AbortController().signal,
  };
  return c;
}

const policy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 1000 };
const settings = { unfencedFailAndError: 'within-lease' as const, leaseMarginMs: 2000 };

describe('job-command retry: unknown outcome is never lost', () => {
  for (const op of OPS) {
    it(`${op}: a frozen transport error keeps outcomeUnknown and attempts`, async () => {
      // An immutable error cannot carry the retry metadata itself.
      const frozen504 = Object.freeze(Object.assign(new Error('gateway'), { status: 504 }));
      const e: any = await executeJobCommandWithRetry(
        () => Promise.reject(frozen504),
        { opId: op, body: { jobKey: '1' }, settings: { ...settings, unfencedFailAndError: 'off' } },
        { maxAttempts: op === 'completeJob' ? 1 : 3, baseDelayMs: 0, maxDelayMs: 0 },
        { clock: fakeClock(), random: { next: () => 0 } }
      ).catch((x) => x);
      expect(e.outcomeUnknown).toBe(true);
      expect(e.attempts).toBe(1);
      expect(e.operationId).toBe(op);
      expect(e.status).toBe(504);
      expect(e.cause).toBe(frozen504);
      expect(classifyJobCommandFailure(e)).toBe('unknown');
    });
  }

  for (const op of ['failJob', 'throwJobError'] as const) {
    it(`${op}: unfenced within-lease stops when backoff crosses the cutoff after 504 then 503`, async () => {
      const clock = fakeClock(0);
      const deadline = 4000; // cutoff = 2000
      const replies = [504, 503, 503, 503];
      let sent = 0;
      const e: any = await executeJobCommandWithRetry(
        () => {
          sent++;
          // The send itself takes time: the clock passes the cutoff during the 503 backoff.
          clock.t += 900;
          return Promise.reject(statusErr(replies[sent - 1]));
        },
        { opId: op, body: { jobKey: '1' }, settings, deadline },
        policy,
        { clock, random: { next: () => 0.999 } }
      ).catch((x) => x);
      expect(clock.t).toBeLessThanOrEqual(deadline);
      expect(e.outcomeUnknown).toBe(true);
      expect(e.attempts).toBe(sent);
      // Every send started before the cutoff.
      expect(sent).toBeLessThanOrEqual(2);
    });
  }

  for (const op of OPS) {
    it(`${op}: 504 then 503 then cancel during backoff is outcome-unknown`, async () => {
      let n = 0;
      let second: () => void = () => {};
      const answered = new Promise<void>((r) => {
        second = r;
      });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (/\/jobs\/\d+\/(completion|failure|error)$/.test(url)) {
          n++;
          const status = n === 1 ? 504 : 503;
          if (n === 2) setTimeout(second, 0);
          return new Response(JSON.stringify({ title: 'X', status }), {
            status,
            headers: { 'Content-Type': 'application/problem+json' },
          });
        }
        return new Response(null, { status: 204 });
      });
      const client: any = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
          // Long backoff after the 503 so the cancel lands with nothing in flight.
          CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 5000,
          CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 5000,
        } as any,
        // No wait after the 504; the full 5 s after the 503.
        random: { next: () => (n < 2 ? 0 : 0.999) },
        fetch: fetchMock as unknown as typeof fetch,
      });
      const jobKey = '2251799813685249' as any;
      const lease = { jobLeaseToken: 'tok' };
      // Leased fail/error retry unknown outcomes too, so all three reach the 503.
      const p: any =
        op === 'completeJob'
          ? client.completeJob({ jobKey })
          : op === 'failJob'
            ? client.failJob({ jobKey, errorMessage: 'x', ...lease })
            : client.throwJobError({ jobKey, errorCode: 'E', ...lease });
      await answered;
      p.cancel();
      const e: any = await p.catch((x: any) => x);
      expect(n).toBe(2);
      expect(e?.outcomeUnknown).toBe(true);
      expect(classifyJobCommandFailure(e)).toBe('unknown');
    });
  }

  for (const op of OPS) {
    it(`${op}: exhausted retries survive thread loss (no follow-up failJob)`, async () => {
      const { port1, port2 } = new MessageChannel();
      const err = Object.assign(statusErr(503), { operationId: op, retriesExhausted: true });
      const tracker = installClientCallHandler(
        port1 as any,
        { [op]: async () => Promise.reject(err) } as any
      );
      const done = new Promise<void>((r) => port2.once('message', () => r()));
      port2.postMessage({ type: 'client-call', callId: 'c1', method: op, args: [{ jobKey: '7' }] });
      await done;
      const meta: any = tracker.lostThreadMeta('7');
      port1.close();
      expect(meta?.retriesExhausted).toBe(true);
    });
  }
});
