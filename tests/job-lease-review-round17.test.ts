import { describe, expect, it } from 'vitest';
import * as Ops from '../src/gen/operations.gen';
import { JOB_LEASE_HANDLE } from '../src/runtime/jobLeaseRegistry';

/**
 * Issue #1025 — review round 17 (PR #1088).
 * The generated job-command operations read caller-owned `jobCommandRetry` options after
 * awaiting request validation. Replacing or mutating them (e.g. JOB_LEASE_HANDLE) while
 * validation is pending redirected the lease fencing to another activation. The options must
 * be snapshotted when the call is invoked, for every job command.
 */
describe('generated job commands snapshot jobCommandRetry before validation', () => {
  for (const op of ['completeJob', 'failJob', 'throwJobError'] as const) {
    it(`${op}: lease fencing uses the options as they were at invocation`, async () => {
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => {
        releaseGate = r;
      });
      let captured: any;
      const core: any = {
        _validation: {
          settings: { req: 'warn', res: 'none' },
          gateRequest: async (_op: string, _s: unknown, v: unknown) => {
            await gate;
            return v;
          },
        },
        _client: {},
        _invokeWithRetry: async (_fn: unknown, o: any) => {
          captured = o;
          return undefined;
        },
      };
      const handleA = { id: 'A' };
      const handleB = { id: 'B' };
      const retry: any = { [JOB_LEASE_HANDLE]: handleA, leaseMarginMs: 1 };
      const options: any = { jobCommandRetry: retry };
      const body: any =
        op === 'completeJob'
          ? { jobKey: '9', variables: {} }
          : op === 'failJob'
            ? { jobKey: '9', errorMessage: 'x', retries: 1 }
            : { jobKey: '9', errorCode: 'E' };
      const p = (Ops as any)[op](core, body, options);
      retry[JOB_LEASE_HANDLE] = handleB;
      retry.leaseMarginMs = 999;
      options.jobCommandRetry = { [JOB_LEASE_HANDLE]: handleB };
      releaseGate();
      await p;
      expect(captured.jobCommand.retry[JOB_LEASE_HANDLE]).toBe(handleA);
      expect(captured.jobCommand.retry.leaseMarginMs).toBe(1);
    });
  }
});
