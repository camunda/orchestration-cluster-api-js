import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { createClientProxy, installClientCallHandler } from '../src/runtime/clientProxy';
import { enrichActivatedJob } from '../src/runtime/jobActions';
import { createJobProxy, createOrderedClient } from '../src/runtime/threadJobProxy';

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as any;
const raw = () =>
  ({ jobKey: 'j1', processInstanceKey: 'p1', jobLeaseToken: 'L1', variables: {} }) as any;

/**
 * #791 (1): a payload that serializes to JSON but cannot be structured-cloned (a function
 * property, an own toJSON) must still be deep-copied: mutating nested data after issuing
 * the command must not change the request that is sent.
 */
describe('in-process helpers snapshot uncloneable payloads deeply', () => {
  const cases: Array<[string, (job: any, payload: any) => Promise<unknown>, string]> = [
    ['complete', (j, p) => j.complete(p), 'completeJob'],
    ['fail', (j, p) => j.fail(p), 'failJob'],
    ['error', (j, p) => j.error(p), 'throwJobError'],
  ];
  const payloads: Array<[string, () => any]> = [
    ['function-valued property', () => ({ nested: { v: 1 }, fn: () => 1 })],
    [
      'own toJSON',
      () => ({
        nested: { v: 1 },
        toJSON() {
          return { nested: this.nested };
        },
      }),
    ],
  ];
  for (const [name, call, method] of cases) {
    for (const [kind, make] of payloads) {
      it(`${name} with ${kind}`, async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const sent: any[] = [];
        const client: any = {};
        for (const m of ['completeJob', 'failJob', 'throwJobError'])
          client[m] = vi.fn(async (req: any) => {
            await gate;
            sent.push([m, JSON.parse(JSON.stringify(req))]);
          });
        const job = enrichActivatedJob(raw(), client, log, { now: () => 0 } as any);
        const payload = make();
        const p = call(job, payload);
        payload.nested.v = 2;
        release();
        await p;
        const [m, req] = sent[0];
        expect(m).toBe(method);
        const body = method === 'completeJob' ? req.variables : req;
        expect(body.nested.v).toBe(1);
        // An own toJSON must not strip the injected activation identity.
        expect(req.jobKey).toBe('j1');
        expect(req.jobLeaseToken).toBe('L1');
      });
    }
  }
});

/**
 * #791 (2): a threaded handler's error is reported once its direct terminal calls reached
 * the main thread, not after their HTTP requests complete.
 */
describe('threaded ordered calls: dispatch is separate from outcome', () => {
  for (const [label, queueHelper] of [
    ['direct call only', false],
    ['direct call behind a queued helper action', true],
  ] as const) {
    it(label, async () => {
      const { port1, port2 } = new MessageChannel();
      const hang = new Promise<never>(() => {});
      const real: any = {
        completeJob: vi.fn(() => hang),
        failJob: vi.fn(() => hang),
      };
      installClientCallHandler(port1, real, { jobKey: 'j1' });
      const job = createJobProxy(raw(), createClientProxy(port2 as any));
      const ordered = createOrderedClient(job, createClientProxy(port2 as any));
      if (queueHelper) await job.complete({});
      void ordered.failJob({ jobKey: 'j1', errorMessage: 'x' }).catch(() => undefined);
      const outcome = await Promise.race([
        job._orderedCallsDispatched().then(() => 'dispatched'),
        new Promise((r) => setTimeout(() => r('timeout'), 500)),
      ]);
      expect(outcome).toBe('dispatched');
      expect(real.failJob).toHaveBeenCalledTimes(1);
      if (queueHelper) expect(real.completeJob).toHaveBeenCalledTimes(1);
      port1.close();
      port2.close();
    });
  }
});
