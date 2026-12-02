import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { createClientProxy, installClientCallHandler } from '../src/runtime/clientProxy';
import { errorWithJobCommandMeta, jobCommandErrorMeta } from '../src/runtime/jobCommandMeta';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';

/**
 * Issue #727 — a threaded handler awaiting a job command through its client proxy must get
 * the same classification as the in-process worker: an unknown outcome or a 404 is not
 * followed by failJob. The metadata (operationId, status, outcomeUnknown) has to survive
 * every message boundary: clientProxy -> threadWorkerEntry -> threadPool -> onError.
 */

const COMMANDS = ['completeJob', 'failJob', 'throwJobError'] as const;
const KINDS = [
  {
    kind: 'unknown',
    make: (op: string) => ({ operationId: op, status: 504, outcomeUnknown: true }),
  },
  { kind: 'not-found', make: (op: string) => ({ operationId: op, status: 404 }) },
] as const;

function cmdError(meta: Record<string, unknown>) {
  return Object.assign(new Error('boom'), meta);
}

describe('job-command error metadata across the thread boundary', () => {
  for (const op of COMMANDS) {
    for (const { kind, make } of KINDS) {
      it(`${op} ${kind}: survives the client proxy round-trip`, async () => {
        const { port1, port2 } = new MessageChannel();
        const client: any = {
          [op]: async () => {
            throw cmdError(make(op));
          },
        };
        installClientCallHandler(port1, client);
        const proxy: any = createClientProxy(port2 as any);
        const e = await proxy[op]({ jobKey: '1' }).catch((x: any) => x);
        port1.close();
        port2.close();
        expect(classifyJobCommandFailure(e)).toBe(kind);
      });

      it(`${op} ${kind}: survives structured cloning of the job result`, () => {
        const meta = structuredClone(jobCommandErrorMeta(cmdError(make(op))));
        expect(classifyJobCommandFailure(errorWithJobCommandMeta('boom', meta))).toBe(kind);
      });

      it(`${op} ${kind}: onError sends no follow-up failJob`, async () => {
        const failed: any[] = [];
        const warns: any[] = [];
        const log: any = {
          level: () => 'info',
          scope: () => log,
          silly() {},
          trace() {},
          debug() {},
          info() {},
          warn: (...a: any[]) => warns.push(a),
          error() {},
        };
        const client: any = {
          logger: () => log,
          failJob: async (r: any) => failed.push(r),
          activateJobs: async () => ({ jobs: [] }),
          clock: { sleep: async () => undefined, now: () => Date.now() },
          random: { next: () => 0.5 },
        };
        const pool: any = {
          ready: Promise.resolve(),
          size: 1,
          busyCount: 0,
          idleCount: 1,
          getIdleWorker: () => ({ id: 1 }),
          dispatch: (_pw: any, _d: any, _m: any, cb: any) => {
            cb.onError(errorWithJobCommandMeta('boom', jobCommandErrorMeta(cmdError(make(op)))));
          },
        };
        const worker: any = new ThreadedJobWorker(client, pool, {
          jobType: 't',
          handlerModule: '/dev/null',
          maxParallelJobs: 1,
          pollIntervalMs: 10_000,
          autoStart: false,
        } as any);
        worker._activation.reserve(1);
        worker._handleJob({ jobKey: '9', retries: 3, variables: {}, customHeaders: {} });
        await vi.waitFor(() => expect(worker.activeJobs).toBe(0));
        expect(failed).toEqual([]);
        expect(warns.length).toBe(1);
      });
    }
  }

  it('a non-job-command error carries no metadata (normal failJob path)', () => {
    expect(jobCommandErrorMeta(cmdError({ operationId: 'getTopology', status: 404 }))).toBe(
      undefined
    );
    expect(
      classifyJobCommandFailure(errorWithJobCommandMeta('x', { operationId: 'x', status: 404 }))
    ).toBe(undefined);
  });
});

describe('job-command target job key across the thread boundary (#737)', () => {
  it('jobKey survives structured cloning and gates classification', () => {
    const meta = structuredClone(
      jobCommandErrorMeta(
        Object.assign(new Error('x'), { operationId: 'completeJob', status: 404, jobKey: 'B' })
      )
    );
    const e = errorWithJobCommandMeta('x', meta);
    expect((e as any).jobKey).toBe('B');
    expect(classifyJobCommandFailure(e, 'A')).toBeUndefined();
    expect(classifyJobCommandFailure(e, 'B')).toBe('not-found');
  });
});
