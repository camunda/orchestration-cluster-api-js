import { afterEach, describe, expect, it, vi } from 'vitest';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { JOB_LEASE_HANDLE } from '../src/runtime/jobLeaseRegistry';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1025 — review round 15 (PR #1088). Defect class: Falcon acknowledgement bookkeeping
 * read caller-owned command options after awaiting the acknowledgement, so mutating them
 * while it was pending settled a different activation (or registry) than the one issued.
 */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('Falcon acknowledgements settle the activation handle the command was issued with', () => {
  for (const op of ['completeJob', 'failJob', 'throwJobError'] as const) {
    it(`${op}: replacing the handle while the ack is pending does not settle the replacement`, async () => {
      const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
      const p = t.connect();
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', submissionCredits: 1 });
      await p;
      const regA = { confirmRemoved: vi.fn(), release: vi.fn() };
      const regB = { confirmRemoved: vi.fn(), release: vi.fn() };
      const handleA = { registry: regA };
      const handleB = { registry: regB };
      const rest: any = { _leaseRegistry: undefined, [op]: vi.fn(async () => 'rest') };
      const c: any = falconCommandClient(rest, t);
      const retry: any = { [JOB_LEASE_HANDLE]: handleA };
      const body: any =
        op === 'completeJob'
          ? { jobKey: '9', variables: {} }
          : op === 'failJob'
            ? { jobKey: '9', errorMessage: 'x', retries: 1 }
            : { jobKey: '9', errorCode: 'E' };
      const done = c[op](body, { jobCommandRetry: retry });
      retry[JOB_LEASE_HANDLE] = handleB;
      const frame = ws.sentOfType(op === 'throwJobError' ? 'throwError' : op)[0];
      ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
      await done;
      expect(regA.release).toHaveBeenCalledWith(handleA);
      expect(regB.release).not.toHaveBeenCalled();
      expect(regB.confirmRemoved).not.toHaveBeenCalled();
      if (op === 'completeJob') expect(regA.confirmRemoved).toHaveBeenCalledWith('9');
      t.close();
    });
  }
});
