import { afterEach, describe, expect, it, vi } from 'vitest';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { JOB_LEASE_HANDLE, JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';
import { executeJobCommandWithRetry, JOB_COMMAND_PRIOR_ATTEMPT } from '../src/runtime/retry';
import { installSendTracking, trackSend } from '../src/runtime/sendTracking';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1025 — review round 16 (PR #1088).
 * 1. Falcon job commands read caller-owned options after awaiting the acknowledgement, so the
 *    REST resend after a 429/503 used options mutated while the ack was pending.
 * 2. A bare-key unfenced retry whose send gate expired (e.g. while authentication delayed the
 *    send) could still be sent although polling had resumed.
 */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('Falcon commands use the options snapshotted at invocation', () => {
  for (const op of ['completeJob', 'failJob', 'throwJobError'] as const) {
    it(`${op}: a 429 REST resend uses the issued handle and retry options, not mutated ones`, async () => {
      const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
      const p = t.connect();
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', submissionCredits: 1 });
      await p;
      const handleA = { registry: { release: vi.fn(), confirmRemoved: vi.fn() } };
      const handleB = { registry: { release: vi.fn(), confirmRemoved: vi.fn() } };
      const seen: any[] = [];
      const rest: any = {
        _leaseRegistry: undefined,
        [op]: vi.fn(async (_req: unknown, o: any) => {
          seen.push(o);
          return 'rest';
        }),
      };
      const c: any = falconCommandClient(rest, t);
      const retry: any = { [JOB_LEASE_HANDLE]: handleA, leaseMarginMs: 1 };
      const opts: any = { jobCommandRetry: retry };
      const body: any =
        op === 'completeJob'
          ? { jobKey: '9', variables: {} }
          : op === 'failJob'
            ? { jobKey: '9', errorMessage: 'x', retries: 1 }
            : { jobKey: '9', errorCode: 'E' };
      const done = c[op](body, opts);
      retry[JOB_LEASE_HANDLE] = handleB;
      retry.leaseMarginMs = 999;
      opts.jobCommandRetry = { [JOB_LEASE_HANDLE]: handleB };
      const frame = ws.sentOfType(op === 'throwJobError' ? 'throwError' : op)[0];
      ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 429 });
      await expect(done).resolves.toBe('rest');
      expect(seen).toHaveLength(1);
      expect(seen[0].jobCommandRetry[JOB_LEASE_HANDLE]).toBe(handleA);
      expect(seen[0].jobCommandRetry.leaseMarginMs).toBe(1);
      expect(seen[0].jobCommandRetry[JOB_COMMAND_PRIOR_ATTEMPT]).toMatchObject({ status: 429 });
      t.close();
    });
  }
});

describe('an expired send gate stops the retry at the send boundary', () => {
  for (const opId of ['failJob', 'throwJobError']) {
    it(`${opId}: gate watchdog expiring during authentication blocks the bare-key retry`, async () => {
      const timers: Array<() => void> = [];
      const reg = new JobLeaseRegistry({
        now: () => 0,
        schedule: (_ms: number, fn: () => void) => {
          timers.push(fn);
          return () => {};
        },
      });
      let intercept: (req: unknown, o: any) => unknown = (r) => r;
      installSendTracking({
        interceptors: {
          request: { use: (fn: any) => (intercept = fn) },
          error: { use: () => {} },
        },
      });
      const fetched = vi.fn(async () => new Response(null, { status: 204 }));
      const tracked = trackSend(fetched as any);
      const signal = new AbortController().signal;
      const op = vi.fn(async () => {
        // Authentication waits; meanwhile the gate's watchdog fires and polling resumes.
        for (const fn of timers.splice(0)) fn();
        const req = new Request('http://localhost/v2/jobs/1/failure', { method: 'POST' });
        intercept(req, { signal });
        return tracked(req);
      });
      await expect(
        executeJobCommandWithRetry(
          op,
          {
            opId,
            body: { jobKey: '1' },
            signal,
            settings: { unfencedFailAndError: 'within-lease', leaseMarginMs: 0 },
            lease: {
              tracked: false,
              fenced: () => false,
              mayRetryUnfenced: () => false,
              armSendGate: (cutoff) => reg.armSendGate('1', undefined, cutoff),
            },
            priorAttempt: Object.assign(new Error('not applied'), { status: 503 }),
          },
          { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 } as any
        )
      ).rejects.toMatchObject({ status: 503 });
      expect(fetched).not.toHaveBeenCalled();
    });
  }
});
