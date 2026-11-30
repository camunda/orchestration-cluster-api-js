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
