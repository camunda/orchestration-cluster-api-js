// The worker's job-command settle path runs through the contract kernel's `settle` machine
// (src/runtime/contractKernel.ts, `Command_Settle` in camunda/orchestration-cluster-api-ada).
// Every way a terminal command can end is mapped to a kernel event, and the slot release and
// completion count come only from the kernel's outputs: each fires at most once, a completion
// only on a confirmed ack, and nothing follows an unknown outcome.
import { describe, expect, it } from 'vitest';
import type { SettleOutput } from '../src/runtime/contractKernel';
import {
  commandSettleOf,
  finishCommandSettle,
  jobCommandCallOptions,
  runTerminalAction,
  terminalActionsSettled,
  trackCommandSettle,
} from '../src/runtime/jobActions';
import { executeJobCommandWithRetry, JOB_COMMAND_NO_ACK_PROBE } from '../src/runtime/retry';

type Outcome = { name: string; result: () => Promise<unknown> };

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

/** Every way one send can end, with the settle phase and outputs it must produce. */
const OUTCOMES: Array<
  Outcome & { phase: string; released: number; completed: number; laterSendSkipped: boolean }
> = [
  {
    name: 'ack ok',
    result: async () => undefined,
    phase: 'confirmed',
    released: 1,
    completed: 1,
    laterSendSkipped: true,
  },
  {
    name: '404 (job gone)',
    result: async () => {
      throw httpError(404);
    },
    phase: 'rejected',
    released: 1,
    completed: 0,
    laterSendSkipped: true,
  },
  {
    name: 'outcome unknown',
    result: async () => {
      throw Object.assign(new Error('socket hang up'), { outcomeUnknown: true });
    },
    phase: 'unknown',
    released: 1,
    completed: 0,
    laterSendSkipped: true,
  },
  {
    name: '504 after send',
    result: async () => {
      throw httpError(504);
    },
    phase: 'unknown',
    released: 1,
    completed: 0,
    laterSendSkipped: true,
  },
  {
    name: '400 rejected with a response',
    result: async () => {
      throw httpError(400);
    },
    phase: 'pending',
    released: 0,
    completed: 0,
    laterSendSkipped: false,
  },
  {
    name: 'provably unsent',
    result: async () => {
      throw new Error('request was never sent');
    },
    phase: 'pending',
    released: 0,
    completed: 0,
    laterSendSkipped: false,
  },
];

function tracked(transport: 'rest' | 'falcon') {
  const job = {};
  const outputs: SettleOutput[] = [];
  trackCommandSettle(job, transport, (o) => outputs.push(o));
  const count = (k: 'releaseSlot' | 'countCompleted') => outputs.filter((o) => o[k]).length;
  return { job, outputs, count };
}

describe('worker command settle via the contract kernel', () => {
  for (const transport of ['rest', 'falcon'] as const) {
    for (const c of OUTCOMES) {
      it(`${transport}: ${c.name} → ${c.phase}`, async () => {
        const { job, count } = tracked(transport);
        await runTerminalAction(job, 'complete', c.result).catch(() => {});
        expect(commandSettleOf(job)?.phase).toBe(c.phase);
        expect(count('releaseSlot')).toBe(c.released);
        expect(count('countCompleted')).toBe(c.completed);

        // A later command: skipped after a final phase (never resent after unknown).
        let sent = false;
        const r = await runTerminalAction(job, 'fail', async () => {
          sent = true;
        });
        expect(r === 'skipped').toBe(c.laterSendSkipped);
        expect(sent).toBe(!c.laterSendSkipped);

        // The handler ends: the slot is released exactly once overall, completion counted
        // at most once, whatever happened.
        finishCommandSettle(job);
        finishCommandSettle(job);
        expect(count('releaseSlot')).toBe(1);
        expect(count('countCompleted')).toBeLessThanOrEqual(1);
      });
    }
  }

  it('a handler that sends nothing is abandoned: slot released, not counted', () => {
    const { job, count } = tracked('falcon');
    finishCommandSettle(job);
    expect(commandSettleOf(job)?.phase).toBe('rejected');
    expect(count('releaseSlot')).toBe(1);
    expect(count('countCompleted')).toBe(0);
  });

  it('the slot is not released while a command is in flight', async () => {
    const { job, count } = tracked('falcon');
    let ack!: () => void;
    const p = runTerminalAction(job, 'complete', () => new Promise<void>((r) => (ack = r)));
    await Promise.resolve();
    await Promise.resolve();
    finishCommandSettle(job); // ignored: the command is `sent`
    expect(commandSettleOf(job)?.phase).toBe('sent');
    expect(count('releaseSlot')).toBe(0);
    ack();
    await p;
    expect(count('releaseSlot')).toBe(1);
    expect(count('countCompleted')).toBe(1);
  });

  const COMMANDS = ['complete', 'fail', 'error', 'cancelWorkflow'] as const;

  for (const command of COMMANDS) {
    it(`${command}: no command reaches the transport once the kernel abandoned the activation`, async () => {
      const { job, count } = tracked('falcon');
      finishCommandSettle(job); // handler ended without a command: slot released
      let sent = false;
      const r = await runTerminalAction(job, command, async () => {
        sent = true;
      });
      expect(r).toBe('skipped');
      expect(sent).toBe(false);
      expect(count('releaseSlot')).toBe(1);
      expect(count('countCompleted')).toBe(0);
    });

    it(`${command}: a send that resolves without an ack (retry answered 404/409) is not counted`, async () => {
      const { job, count } = tracked('rest');
      await runTerminalAction(job, command, async () => {
        // The retry layer reports a resolved-without-ack outcome through the call options.
        const opts = jobCommandCallOptions(job as any) as any;
        opts.jobCommandRetry[JOB_COMMAND_NO_ACK_PROBE]();
      });
      expect(commandSettleOf(job)?.phase).toBe('rejected');
      expect(count('releaseSlot')).toBe(1);
      expect(count('countCompleted')).toBe(0);
    });
  }

  for (const [opId, status, fenced] of [
    ['completeJob', 404, false],
    ['failJob', 404, true],
    ['completeJob', 409, true],
    ['throwJobError', 409, true],
  ] as const) {
    it(`retry layer: ${opId} retry answered ${status} reports no ack`, async () => {
      let calls = 0;
      let noAck = 0;
      const r = await executeJobCommandWithRetry(
        async () => {
          calls++;
          throw httpError(calls === 1 ? 503 : status);
        },
        {
          opId,
          body: { jobKey: '1', ...(fenced ? { jobLeaseToken: 't' } : {}) },
          settings: { unfencedFailAndError: 'off', leaseMarginMs: 0 },
          onNoAck: () => noAck++,
        },
        { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 }
      );
      expect(r).toBeUndefined();
      expect(noAck).toBe(1);
    });
  }
});

describe('drain finalization has no gap for a follow-up command', () => {
  // The worker finalizes the settle tracker (abandon) when the drain sees a stable tail. It
  // must do so synchronously at that check: any continuation of a settled drain (where a
  // follow-up command could be queued and start) must already observe a final phase, or a
  // follow-up that is `sent` when `abandon` arrives makes it ignored and, after a second
  // 400, leaves the Falcon slot held forever.
  it('a continuation of the settled drain already observes the finalized tracker', async () => {
    const job = {};
    const outs: SettleOutput[] = [];
    trackCommandSettle(job, 'falcon', (o) => outs.push(o));
    const first = runTerminalAction(job, 'complete', async () => {
      throw httpError(400);
    });
    first.catch(() => {});
    let seen: string | undefined;
    const finalizing = terminalActionsSettled(job, () => finishCommandSettle(job));
    // Registered before any `.finally()` a finalizer could add: runs in the gap.
    void finalizing.then(() => {
      seen = commandSettleOf(job)?.phase;
    });
    await finalizing;
    expect(seen).toBeDefined();
    expect(seen).not.toBe('pending');
    expect(outs.filter((o) => o.releaseSlot).length).toBe(1);
    // A follow-up issued now is skipped: it never reaches the transport.
    let sent = false;
    expect(
      await runTerminalAction(job, 'fail', async () => {
        sent = true;
      })
    ).toBe('skipped');
    expect(sent).toBe(false);
  });
});
