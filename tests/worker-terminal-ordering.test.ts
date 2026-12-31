import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { createClientProxy, installClientCallHandler } from '../src/runtime/clientProxy';
import { runTerminalAction, terminalState } from '../src/runtime/jobActions';
import { createJobProxy, createOrderedClient, isSendable } from '../src/runtime/threadJobProxy';

/**
 * Issue #763 — a threaded handler's direct terminal calls and its queued job-helper actions
 * reach the activation's terminal state machine in the order the handler issued them, and
 * every terminal command for the activation (including cancelling its process) uses it.
 */

const jobData = { jobKey: '1', processInstanceKey: '9', jobLeaseToken: null };

describe('threaded job proxy: direct terminal calls follow queued helper actions', () => {
  const directCalls: Array<[string, any]> = [
    ['completeJob', { jobKey: '1' }],
    ['failJob', { jobKey: '1', errorMessage: 'x', retries: 0 }],
    ['throwJobError', { jobKey: '1', errorCode: 'E' }],
    ['cancelProcessInstance', { processInstanceKey: '9' }],
  ];
  for (const [method, arg] of directCalls) {
    it(`job.complete() then client.${method}() sends the completion first, once`, async () => {
      const order: string[] = [];
      const client: any = new Proxy({}, { get: (_t, m: string) => async () => void order.push(m) });
      const job = createJobProxy(jobData, client);
      const ordered = createOrderedClient(job, client);
      await job.complete({ a: 1 });
      await ordered[method](arg);
      expect(order).toEqual(['completeJob', method]);
      // Flushed: not reported again for the main thread to re-send.
      expect(job._terminalActions).toEqual([]);
      expect(job._flushed).toBe(true);
    });
  }

  it('calls for other jobs and non-terminal calls are forwarded untouched', async () => {
    const order: string[] = [];
    const client: any = new Proxy({}, { get: (_t, m: string) => async () => void order.push(m) });
    const job = createJobProxy(jobData, client);
    const ordered = createOrderedClient(job, client);
    await job.complete({});
    await ordered.completeJob({ jobKey: '2' });
    await ordered.cancelProcessInstance({ processInstanceKey: '8' });
    await ordered.updateJob({ jobKey: '1', changeset: {} });
    expect(order).toEqual(['completeJob', 'cancelProcessInstance', 'updateJob']);
    expect(job._terminalActions).toHaveLength(1);
  });
});

describe('threaded job proxy: the stored snapshot must itself be sendable', () => {
  it('a circular payload made serializable only by a class toJSON is rejected', () => {
    class Box {
      self: unknown;
      constructor() {
        this.self = this;
      }
      toJSON() {
        return { ok: true };
      }
    }
    expect(isSendable({ args: [{ variables: new Box() }] })).toBe(false);
  });
});

describe('threaded handler: a direct cancelProcessInstance shares the activation ledger', () => {
  it('cancelling this job’s process instance settles the ledger', async () => {
    const client = { cancelProcessInstance: vi.fn(async () => undefined) };
    const ledger = {};
    const { port1, port2 } = new MessageChannel();
    installClientCallHandler(port1, client as any, {
      jobKey: '1',
      processInstanceKey: '9',
      terminalLedger: ledger,
    });
    const proxy = createClientProxy(port2) as any;
    await proxy.cancelProcessInstance({ processInstanceKey: '9' });
    expect(terminalState(ledger)).toBe('settled');
    const send = vi.fn(async () => undefined);
    expect(await runTerminalAction(ledger, 'complete', send)).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
    // Another process instance is not this activation's terminal command.
    const other = {};
    const ch = new MessageChannel();
    installClientCallHandler(ch.port1, client as any, {
      jobKey: '1',
      processInstanceKey: '9',
      terminalLedger: other,
    });
    await (createClientProxy(ch.port2) as any).cancelProcessInstance({ processInstanceKey: '8' });
    expect(terminalState(other)).not.toBe('settled');
    port1.close();
    port2.close();
    ch.port1.close();
    ch.port2.close();
  });
});

describe('threaded job proxy: helpers issued after a direct call follow it', () => {
  it('client.completeJob() then job.fail() sends the completion first', async () => {
    const order: string[] = [];
    const client: any = new Proxy({}, { get: (_t, m: string) => async () => void order.push(m) });
    const job = createJobProxy(jobData, client);
    const ordered = createOrderedClient(job, client);
    await job.complete({});
    const p = ordered.completeJob({ jobKey: '1' });
    await job.fail({ errorMessage: 'x' });
    await p;
    // Only the helper issued before the direct call was flushed; the later failure is
    // still queued (reported after), so it cannot overtake the direct completion.
    expect(order).toEqual(['completeJob', 'completeJob']);
    expect(job._terminalActions.map((a: any) => a.method)).toEqual(['failJob']);
  });

  it('exposes the pending ordered calls so the entry point can await them before closing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const order: string[] = [];
    const client: any = new Proxy(
      {},
      {
        get: (_t, m: string) => async () => {
          if (m === 'failJob') await gate;
          order.push(m);
        },
      }
    );
    const job = createJobProxy(jobData, client);
    const ordered = createOrderedClient(job, client);
    await job.fail({ errorMessage: 'x' });
    void ordered.completeJob({ jobKey: '1' });
    let settled = false;
    const s = job._orderedCallsSettled().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await s;
    expect(order).toEqual(['failJob', 'completeJob']);
  });
});

describe('send evidence survives error normalization', () => {
  it('a wrapper whose cause carries a status or unknown outcome is not provably unsent', async () => {
    const { isProvablyUnsent } = await import('../src/runtime/sendTracking');
    const wrap = (cause: unknown) => Object.assign(new Error('wrapped'), { cause });
    expect(isProvablyUnsent(wrap({ status: 500 }))).toBe(false);
    expect(isProvablyUnsent(wrap(wrap({ outcomeUnknown: true })))).toBe(false);
    expect(isProvablyUnsent(wrap(new TypeError('fetch failed')))).toBe(true);
  });
});

describe('threaded job.fail(): the kernel retry default is set before either delivery path', () => {
  const recorder = () => {
    const sent: any[] = [];
    const client: any = new Proxy(
      {},
      { get: (_t, m: string) => async (body: any) => void sent.push({ m, ...body }) }
    );
    return { sent, client };
  };

  it.each([
    [{ errorMessage: 'x' }, 2],
    [{ errorMessage: 'x', retries: 7 }, 7],
    [{ errorMessage: 'x', retries: 0 }, 0],
    [{ errorMessage: 'x', retries: -1 }, -1],
  ])('%o sends retries %i, reported or flushed', async (reason, retries) => {
    const { sent, client } = recorder();
    const job = createJobProxy({ ...jobData, retries: 3 }, client);
    job.retries = 99; // the default comes from the activation, not the handler-mutable job
    await job.fail(reason);
    expect(job._terminalActions[0].args[0].retries).toBe(retries);
    await createOrderedClient(job, client).completeJob({ jobKey: jobData.jobKey });
    expect(sent.map((s) => s.m)).toEqual(['failJob', 'completeJob']);
    expect(sent[0].retries).toBe(retries);
  });

  it('a direct client.failJob() is sent as the handler wrote it', async () => {
    const { sent, client } = recorder();
    const job = createJobProxy({ ...jobData, retries: 3 }, client);
    await createOrderedClient(job, client).failJob({ jobKey: jobData.jobKey, errorMessage: 'x' });
    expect(sent[0]).not.toHaveProperty('retries');
  });
});
