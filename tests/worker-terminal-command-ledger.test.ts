import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { createJobProxy } from '../src/runtime/threadJobProxy';

/**
 * Issue #753 — when a handler already sent a terminal command for its job (complete,
 * fail or throwError, as recorded in the per-activation command ledger), the worker sends
 * no automatic complete when the handler returns, and no automatic failJob when it throws.
 *
 * Asserted for every terminal command (the defect class), each followed by a normal
 * return and by a throw.
 */

type Command = 'complete' | 'fail' | 'error';
const PATHS: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
};
const COMMANDS: Command[] = ['complete', 'fail', 'error'];

const job = {
  jobKey: '2251799813685249',
  type: 'test-task',
  processInstanceKey: '2251799813685250',
  processDefinitionKey: '2251799813685251',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'task-1',
  elementInstanceKey: '2251799813685252',
  retries: 3,
  deadline: '2099-01-01T00:00:00.000Z',
  variables: {},
  customHeaders: {},
  worker: 'w',
  tenantId: '<default>',
  jobLeaseToken: null,
  kind: 'BPMN_ELEMENT',
  listenerEventType: 'UNSPECIFIED',
  rootProcessInstanceKey: null,
  userTask: null,
  tags: [],
};

function makeServer(status: number) {
  const sent: Command[] = [];
  let activated = false;
  const json = (s: number, body: unknown) =>
    new Response(s === 204 ? null : JSON.stringify(body), {
      status: s,
      headers: { 'Content-Type': 'application/json' },
    });
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/\/jobs\/activation\b/.test(url)) {
      const jobs = activated ? [] : [job];
      activated = true;
      return json(200, { jobs });
    }
    for (const c of COMMANDS) {
      if (PATHS[c].test(url)) {
        sent.push(c);
        return status === 204 ? json(204, null) : json(status, { title: 'X', status });
      }
    }
    return json(204, null);
  });
  const logs: any[] = [];
  const client = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
    } as any,
    fetch: fetchMock as unknown as typeof fetch,
    log: { level: 'debug', transport: (e: any) => logs.push(e) },
  } as any);
  return { client, sent, logs };
}

const send = (j: any, c: Command) =>
  c === 'complete'
    ? j.complete()
    : c === 'fail'
      ? j.fail({ errorMessage: 'x' })
      : j.error({ errorCode: 'E' });

async function runWorker(handler: (j: any) => Promise<any>, status = 204) {
  const { client, sent, logs } = makeServer(status);
  let settled = false;
  const worker = client.createJobWorker({
    jobType: 'test-task',
    maxParallelJobs: 1,
    pollIntervalMs: 5,
    jobHandler: async (j) => {
      try {
        return await handler(j);
      } finally {
        settled = true;
      }
    },
  });
  const deadline = Date.now() + 5000;
  while (!settled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  expect(settled).toBe(true);
  const { timedOut } = await worker.stopGracefully({ waitUpToMs: 5000 });
  expect(timedOut).toBe(false);
  return { sent, logs };
}

describe('JobWorker: no automatic terminal command after the handler sent one', () => {
  for (const c of COMMANDS) {
    it(`${c}, then return: exactly one command (${c})`, async () => {
      const { sent } = await runWorker(async (j) => send(j, c));
      expect(sent).toEqual([c]);
    });
    it(`${c}, then throw: no failJob follows`, async () => {
      const { sent, logs } = await runWorker(async (j) => {
        await send(j, c);
        throw new Error('boom after command');
      });
      expect(sent).toEqual([c]);
      expect(JSON.stringify(logs)).toContain('job.autoFail.skipped');
    });
    it(`${c} with a rejected outcome, then throw: no failJob follows`, async () => {
      const { sent } = await runWorker(async (j) => {
        await send(j, c).catch(() => {});
        throw new Error('boom after command');
      }, 400);
      expect(sent).toEqual([c]);
    });
  }
  it('overlapping attempts: an unsent complete does not clear a sent fail', async () => {
    const { sent } = await runWorker(async (j) => {
      const circular: any = {};
      circular.self = circular;
      await Promise.allSettled([j.complete(circular), j.fail({ errorMessage: 'x' })]);
      throw new Error('boom after commands');
    });
    expect(sent).toEqual(['fail']);
  });
  it('an unsent command alone still lets the automatic failJob through', async () => {
    const { sent } = await runWorker(async (j) => {
      const circular: any = {};
      circular.self = circular;
      await j.complete(circular).catch(() => {});
      throw new Error('boom after unsent command');
    });
    expect(sent).toEqual(['fail']);
  });
  it('a throw without any command still sends the automatic failJob', async () => {
    const { sent } = await runWorker(async () => {
      throw new Error('boom');
    });
    expect(sent).toEqual(['fail']);
  });
});

describe('threaded job proxy: first terminal command wins', () => {
  for (const c of COMMANDS) {
    it(`${c} is not overwritten by a later terminal command`, async () => {
      const j = createJobProxy({ ...job }, {});
      await send(j, c);
      for (const other of COMMANDS) await send(j, other);
      const method = { complete: 'completeJob', fail: 'failJob', error: 'throwJobError' }[c];
      expect(j._completionAction.method).toBe(method);
    });
    it(`${c} is kept as the terminal action when cancelWorkflow follows`, async () => {
      const j = createJobProxy({ ...job }, {});
      await send(j, c);
      await j.cancelWorkflow();
      const method = { complete: 'completeJob', fail: 'failJob', error: 'throwJobError' }[c];
      expect(j._terminalAction.method).toBe(method);
    });
  }
});
