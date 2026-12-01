import { describe, expect, it, vi } from 'vitest';
import { enrichActivatedJob } from '../src/runtime/jobActions';
import { attemptMayHaveApplied } from '../src/runtime/sendTracking';
import { createJobProxy, createOrderedClient } from '../src/runtime/threadJobProxy';

/**
 * A terminal command is fixed when it is issued: its job key, lease token and payload are
 * snapshotted at enqueue time, so mutating them while it waits behind earlier commands
 * cannot retarget it to another job (bypassing that job's activation ledger) or change it.
 */
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as any;
const raw = () =>
  ({ jobKey: 'j1', processInstanceKey: 'p1', jobLeaseToken: 'L1', variables: {} }) as any;

describe('in-process job helpers', () => {
  const cases: Array<[string, (job: any, payload: any) => Promise<unknown>, string]> = [
    ['complete', (j, p) => j.complete(p), 'completeJob'],
    ['fail', (j, p) => j.fail(p), 'failJob'],
    ['error', (j, p) => j.error(p), 'throwJobError'],
    ['cancelWorkflow', (j) => j.cancelWorkflow(), 'cancelProcessInstance'],
  ];
  for (const [name, call, method] of cases) {
    it(`${name}: queued command keeps the identity and payload it was issued with`, async () => {
      const sent: any[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const client: any = {
        // The first command blocks with an HTTP 400 (rejected), so the next one queues.
        throwJobError: vi.fn(async (req: any) => {
          sent.push(['throwJobError', req]);
          if (sent.length === 1) {
            await gate;
            throw Object.assign(new Error('bad'), { status: 400 });
          }
        }),
      };
      for (const m of ['completeJob', 'failJob', 'cancelProcessInstance'])
        client[m] = vi.fn(async (req: any) => sent.push([m, req]));
      const r = raw();
      const job = enrichActivatedJob(r, client, log, { now: () => 0 } as any);
      const first = job.error({ errorCode: 'E' } as any).catch(() => undefined);
      const payload: any = { nested: { v: 1 }, retries: 1 };
      const queued = call(job, payload);
      payload.nested.v = 2;
      payload.jobKey = 'other';
      r.jobKey = 'other';
      r.processInstanceKey = 'other';
      r.jobLeaseToken = 'L2';
      release();
      await first;
      await queued;
      const [m, req] = sent[sent.length - 1];
      expect(m).toBe(method);
      if (method === 'cancelProcessInstance') expect(req).toEqual({ processInstanceKey: 'p1' });
      else {
        expect(req.jobKey).toBe('j1');
        expect(req.jobLeaseToken).toBe('L1');
        const body = method === 'completeJob' ? req.variables : req;
        expect(body.nested.v).toBe(1);
      }
    });
  }
});

describe('threaded ordered client', () => {
  it('a direct terminal call queued behind helper actions keeps its arguments', async () => {
    const calls: any[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const client: any = {
      completeJob: vi.fn(async (req: any) => {
        calls.push(['completeJob', req]);
        await gate;
      }),
      failJob: vi.fn(async (req: any) => calls.push(['failJob', req])),
    };
    const job = createJobProxy(
      { jobKey: 'j1', processInstanceKey: 'p1', jobLeaseToken: 'L1' },
      client
    );
    const ordered = createOrderedClient(job, client);
    await job.complete({ a: 1 });
    const arg: any = { jobKey: 'j1', retries: 0, errorMessage: 'm' };
    const p = ordered.failJob(arg);
    arg.jobKey = 'j2';
    arg.errorMessage = 'changed';
    release();
    await p;
    expect(calls.map((c) => c[0])).toEqual(['completeJob', 'failJob']);
    expect(calls[1][1]).toMatchObject({ jobKey: 'j1', errorMessage: 'm' });
  });

  it('identity is fixed at creation: mutating job.jobKey does not retarget helpers or ordering', async () => {
    const calls: any[] = [];
    const client: any = {
      completeJob: vi.fn(async (req: any) => calls.push(['completeJob', req])),
      failJob: vi.fn(async (req: any) => calls.push(['failJob', req])),
    };
    const job = createJobProxy(
      { jobKey: 'j1', processInstanceKey: 'p1', jobLeaseToken: 'L1' },
      client
    );
    const ordered = createOrderedClient(job, client);
    job.jobKey = 'j2';
    job.jobLeaseToken = 'L2';
    await job.complete({});
    expect(job._terminalActions[0].args[0]).toMatchObject({ jobKey: 'j1', jobLeaseToken: 'L1' });
    expect(Object.isFrozen(job._terminalActions[0].args[0])).toBe(true);
    // A direct call for the real job still flushes the queued helper first.
    await ordered.failJob({ jobKey: 'j1', retries: 0 });
    expect(calls.map((c) => c[0])).toEqual(['completeJob', 'failJob']);
  });
});

describe('attemptMayHaveApplied', () => {
  it.each([
    [{ outcomeUnknown: true }, true],
    [{ status: 500 }, true],
    [{ status: 504 }, true],
    [{ response: { status: 502 } }, true],
    [{ status: 503 }, false],
    [{ status: 400 }, false],
    [{ status: 429 }, false],
    [new Error('wrap', { cause: { outcomeUnknown: true } }), true],
  ])('%o -> %s', (err, expected) => {
    expect(attemptMayHaveApplied(err)).toBe(expected);
  });
});

describe('snapshotting binary payloads (Object.freeze throws on non-empty typed arrays)', () => {
  const binaries = () => ({
    u8: new Uint8Array([1, 2]),
    f64: new Float64Array([1.5]),
    dv: new DataView(new ArrayBuffer(2)),
    buf: new ArrayBuffer(4),
    nested: { b: Buffer.from('hi') },
  });
  it.each(['complete', 'fail', 'error'] as const)(
    'in-process %s sends the payload',
    async (cmd) => {
      const sent: any[] = [];
      const client: any = {};
      for (const m of ['completeJob', 'failJob', 'throwJobError'])
        client[m] = vi.fn(async (req: any) => sent.push(req));
      const job: any = enrichActivatedJob(raw(), client, log, { now: () => 0 } as any);
      const payload: any =
        cmd === 'complete' ? { variables: binaries() } : { errorCode: 'E', variables: binaries() };
      await job[cmd](payload);
      expect(sent).toHaveLength(1);
      expect(sent[0].jobKey).toBe('j1');
    }
  );
  it('in-process complete sends a payload of only typed arrays (clone path)', async () => {
    const sent: any[] = [];
    const client: any = { completeJob: vi.fn(async (req: any) => sent.push(req)) };
    const job: any = enrichActivatedJob(raw(), client, log, { now: () => 0 } as any);
    await job.complete({ variables: { u8: new Uint8Array([1, 2]) } });
    expect(sent).toHaveLength(1);
  });
  it('threaded helpers and ordered client send the payload', async () => {
    const sent: any[] = [];
    const client: any = {
      completeJob: vi.fn(async (req: any) => sent.push(req)),
      failJob: vi.fn(async (req: any) => sent.push(req)),
    };
    const job = createJobProxy(
      { jobKey: 'j1', processInstanceKey: 'p1', jobLeaseToken: 'L1' },
      client
    );
    await job.complete(binaries());
    expect(job._terminalActions).toHaveLength(1);
    const job2 = createJobProxy(
      { jobKey: 'j2', processInstanceKey: 'p1', jobLeaseToken: 'L1' },
      client
    );
    await createOrderedClient(job2, client).failJob({
      jobKey: 'j2',
      retries: 0,
      variables: binaries(),
    });
    expect(sent).toHaveLength(1);
  });
});
