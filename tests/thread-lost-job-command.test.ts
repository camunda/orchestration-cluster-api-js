import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { installClientCallHandler } from '../src/runtime/clientProxy';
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

const tick = () => new Promise((r) => setTimeout(r, 10));

function callMsg(method: string, jobKey = '7') {
  return { type: 'client-call', callId: `c-${method}`, method, args: [{ jobKey }] };
}

describe('client call tracker: outcome of job commands when the thread is lost', () => {
  for (const op of COMMANDS) {
    it(`${op}: in flight -> outcome unknown for that job`, async () => {
      const { port1, port2 } = new MessageChannel();
      const tracker = installClientCallHandler(
        port1 as any,
        {
          [op]: () => new Promise(() => {}),
        } as any
      );
      port2.postMessage(callMsg(op));
      await tick();
      const meta: any = tracker.lostThreadMeta();
      port1.close();
      expect(meta).toMatchObject({ operationId: op, outcomeUnknown: true, jobKey: '7' });
    });

    it(`${op}: applied -> no follow-up failJob`, async () => {
      const { port1, port2 } = new MessageChannel();
      const tracker = installClientCallHandler(port1 as any, { [op]: async () => ({}) } as any);
      port2.postMessage(callMsg(op));
      await tick();
      const meta: any = tracker.lostThreadMeta();
      port1.close();
      expect(meta?.operationId).toBe(op);
    });

    it(`${op}: failed with a known not-applied status -> normal failJob path`, async () => {
      const { port1, port2 } = new MessageChannel();
      const tracker = installClientCallHandler(
        port1 as any,
        {
          [op]: async () => {
            throw Object.assign(new Error('bad'), { operationId: op, status: 400 });
          },
        } as any
      );
      port2.postMessage(callMsg(op));
      await tick();
      const meta = tracker.lostThreadMeta();
      port1.close();
      expect(meta).toBeUndefined();
    });
  }

  it('a non-job-command call in flight carries no metadata', async () => {
    const { port1, port2 } = new MessageChannel();
    const tracker = installClientCallHandler(
      port1 as any,
      {
        getTopology: () => new Promise(() => {}),
      } as any
    );
    port2.postMessage(callMsg('getTopology'));
    await tick();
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
      const client: any = {
        logger: () => log,
        [op]: () => new Promise(() => {}),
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
      await tick();
      (pool as any)._rejectWorkerTask(pw, 'Worker thread exited unexpectedly (code 1)');
      clientPort.close();
      expect(err).toBeInstanceOf(Error);
      expect(classifyJobCommandFailure(err, '7')).toBe('unknown');
    });
  }
});
