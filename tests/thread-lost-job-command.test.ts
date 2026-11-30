import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { installClientCallHandler } from '../src/runtime/clientProxy';
import { errorWithJobCommandMeta } from '../src/runtime/jobCommandMeta';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';
import { ThreadPool } from '../src/runtime/threadPool';

/**
 * #737 review — a worker thread that exits or errors while a job command it sent through the
 * client proxy is still running (or after it was applied / got an unknown outcome) must not
 * lead to a follow-up failJob. The pool's rejection carries that command's metadata.
 *
 * Asserted for every job command (the defect class). Needs `dist/threadWorkerEntry.js`
 * for the pool-level cases, like the other threaded tests.
 */

const COMMANDS = ['completeJob', 'failJob', 'throwJobError'] as const;

function callMsg(method: string, jobKey = '7') {
  return { type: 'client-call', callId: `c-${method}-${jobKey}`, method, args: [{ jobKey }] };
}

/** A promise plus its resolver: lets a mock signal that the main-thread handler reached it. */
function signal() {
  let fire!: () => void;
  const fired = new Promise<void>((r) => {
    fire = r;
  });
  return { fire, fired };
}

/** Resolves when the main thread has replied to `callId` (the command has settled). */
function replied(port: any, callId: string) {
  return new Promise<void>((resolve) => {
    const h = (m: any) => {
      if (m?.type === 'client-call-result' && m.callId === callId) {
        port.off('message', h);
        resolve();
      }
    };
    port.on('message', h);
  });
}

describe('client call tracker: outcome of job commands when the thread is lost', () => {
  for (const op of COMMANDS) {
    it(`${op}: in flight -> outcome unknown for that job`, async () => {
      const { port1, port2 } = new MessageChannel();
      const started = signal();
      const tracker = installClientCallHandler(
        port1 as any,
        {
          [op]: () => {
            started.fire();
            return new Promise(() => {});
          },
        } as any
      );
      port2.postMessage(callMsg(op));
      await started.fired;
      const meta: any = tracker.lostThreadMeta();
      port1.close();
      expect(meta).toMatchObject({ operationId: op, outcomeUnknown: true, jobKey: '7' });
    });

    it(`${op}: applied -> no follow-up failJob`, async () => {
      const { port1, port2 } = new MessageChannel();
      const tracker = installClientCallHandler(port1 as any, { [op]: async () => ({}) } as any);
      const done = replied(port2, callMsg(op).callId);
      port2.postMessage(callMsg(op));
      await done;
      const meta: any = tracker.lostThreadMeta();
      port1.close();
      expect(meta?.operationId).toBe(op);
    });

    it(`${op}: failed with a known not-applied status -> no failJob (job-command error)`, async () => {
      const { port1, port2 } = new MessageChannel();
      let ran = false;
      const tracker = installClientCallHandler(
        port1 as any,
        {
          [op]: async () => {
            ran = true;
            throw Object.assign(new Error('bad'), { operationId: op, status: 400 });
          },
        } as any
      );
      const done = replied(port2, callMsg(op).callId);
      port2.postMessage(callMsg(op));
      await done;
      expect(ran).toBe(true);
      const meta = tracker.lostThreadMeta();
      port1.close();
      expect(meta?.operationId).toBe(op);
      expect(meta?.status).toBe(400);
      expect(classifyJobCommandFailure(errorWithJobCommandMeta('lost', meta))).toBe('rejected');
    });
  }

  for (const op of COMMANDS) {
    it(`${op}: an in-flight command for another job does not decide this job`, async () => {
      const { port1, port2 } = new MessageChannel();
      const started = signal();
      const tracker = installClientCallHandler(
        port1 as any,
        {
          [op]: () => {
            started.fire();
            return new Promise(() => {});
          },
        } as any
      );
      port2.postMessage(callMsg(op, '99'));
      await started.fired;
      const mine = tracker.lostThreadMeta('7');
      const other: any = tracker.lostThreadMeta('99');
      port1.close();
      expect(mine).toBeUndefined();
      expect(other).toMatchObject({ operationId: op, jobKey: '99' });
    });

    it(`${op}: a later settled command for another job keeps this job's outcome`, async () => {
      const { port1, port2 } = new MessageChannel();
      const tracker = installClientCallHandler(port1 as any, { [op]: async () => ({}) } as any);
      const a = replied(port2, callMsg(op, '7').callId);
      port2.postMessage(callMsg(op, '7'));
      await a;
      const b = replied(port2, callMsg(op, '99').callId);
      port2.postMessage(callMsg(op, '99'));
      await b;
      const mine: any = tracker.lostThreadMeta('7');
      const other: any = tracker.lostThreadMeta('99');
      const none = tracker.lostThreadMeta('5');
      port1.close();
      expect(mine).toMatchObject({ operationId: op, jobKey: '7' });
      expect(other).toMatchObject({ operationId: op, jobKey: '99' });
      expect(none).toBeUndefined();
    });
  }

  it('a non-job-command call in flight carries no metadata', async () => {
    const { port1, port2 } = new MessageChannel();
    const started = signal();
    const tracker = installClientCallHandler(
      port1 as any,
      {
        getTopology: () => {
          started.fire();
          return new Promise(() => {});
        },
      } as any
    );
    port2.postMessage(callMsg('getTopology'));
    await started.fired;
    const meta = tracker.lostThreadMeta();
    port1.close();
    expect(meta).toBeUndefined();
  });
});

describe('ThreadPool: thread lost after a job command was sent', () => {
  let pool: ThreadPool | undefined;
  afterEach(() => {
    pool?.terminate();
    pool = undefined;
  });

  for (const op of COMMANDS) {
    it(`${op}: the rejection is classified outcome-unknown for the job`, async () => {
      const log: any = { level: () => 'error', scope: () => log };
      for (const k of ['silly', 'trace', 'debug', 'info', 'warn', 'error']) log[k] = () => {};
      const started = signal();
      const client: any = {
        logger: () => log,
        [op]: () => {
          started.fire();
          return new Promise(() => {});
        },
      };
      pool = new ThreadPool(client, 1);
      await pool.ready;
      const pw: any = (pool as any)._pool[0];
      pw.ready = true;
      let clientPort: any;
      pw.worker.postMessage = (msg: any) => {
        clientPort = msg.clientPort;
      };
      let err: any;
      await pool.dispatch(pw, { jobKey: '7' }, '/dev/null', {
        onComplete: () => {},
        onError: (e) => {
          err = e;
        },
      });
      clientPort.postMessage(callMsg(op));
      await started.fired;
      (pool as any)._rejectWorkerTask(pw, 'Worker thread exited unexpectedly (code 1)');
      clientPort.close();
      expect(err).toBeInstanceOf(Error);
      expect(classifyJobCommandFailure(err, '7')).toBe('unknown');
    });
  }
});
