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

function makeServer(status: number, delayMs = 0) {
  const sent: Array<Command | 'cancel'> = [];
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
    if (/\/process-instances\/\d+\/cancellation$/.test(url)) {
      sent.push('cancel');
      return json(204, null);
    }
    for (const c of COMMANDS) {
      if (PATHS[c].test(url)) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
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

async function runWorker(handler: (j: any) => Promise<any>, status = 204, delayMs = 0) {
  const { client, sent, logs } = makeServer(status, delayMs);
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
  // Let any stray (un-awaited) command the handler left behind run to completion.
  await new Promise((r) => setTimeout(r, 150));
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('JobWorker: terminal actions are serialized per activation (first wins)', () => {
  it('handler-fail-then-throw: an in-flight fail is not followed by an automatic failJob', async () => {
    const { sent } = await runWorker(
      async (j) => {
        void j.fail({ errorMessage: 'intended' }).catch(() => {});
        throw new Error('boom while fail in flight');
      },
      204,
      50
    );
    expect(sent).toEqual(['fail']);
  });
  it('handler-command-then-throw: an in-flight command that turns out unsent still gets the automatic failJob', async () => {
    const { sent } = await runWorker(async (j) => {
      const circular: any = {};
      circular.self = circular;
      void j.complete(circular).catch(() => {});
      throw new Error('boom while complete in flight');
    });
    expect(sent).toEqual(['fail']);
  });
  it('handler-complete-racing-timeout: a complete in flight when the handler times out wins', async () => {
    const { sent } = await runWorker(
      async (j) => {
        const done = j.complete();
        done.catch(() => {});
        await Promise.race([
          done,
          sleep(5).then(() => {
            throw new Error('handler timeout');
          }),
        ]);
      },
      204,
      50
    );
    expect(sent).toEqual(['complete']);
  });
  it('handler-complete-racing-timeout: a complete issued after the timeout failJob is not sent', async () => {
    const { sent } = await runWorker(
      async (j) => {
        setTimeout(() => void j.complete().catch(() => {}), 10);
        throw new Error('handler timeout');
      },
      204,
      50
    );
    expect(sent).toEqual(['fail']);
  });
  it('cancellation during an in-flight fail is not sent', async () => {
    const { sent } = await runWorker(
      async (j) => {
        const failing = j.fail({ errorMessage: 'intended' });
        await j.cancelWorkflow();
        await failing;
      },
      204,
      50
    );
    expect(sent).toEqual(['fail']);
  });
  it('a definitively rejected command lets the handler send another one', async () => {
    const { sent } = await runWorker(async (j) => {
      await j.complete().catch(() => j.fail({ errorMessage: 'fallback' }).catch(() => {}));
    }, 400);
    expect(sent).toEqual(['complete', 'fail']);
  });
});

describe('threaded job proxy: first terminal command wins', () => {
  it('cancelWorkflow after fail does not replace the fail as the completion action', async () => {
    const j = createJobProxy({ ...job }, {});
    void j.fail({ errorMessage: 'intended' });
    await j.cancelWorkflow();
    expect(j._completionAction.method).toBe('failJob');
  });
  it('a terminal command after cancelWorkflow does not replace it', async () => {
    const j = createJobProxy({ ...job }, {});
    await j.cancelWorkflow();
    await j.fail({ errorMessage: 'x' });
    expect(j._completionAction.method).toBe('cancelProcessInstance');
  });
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

describe('JobWorker: a stalled terminal command does not hold the slot (#753)', () => {
  for (const c of COMMANDS) {
    it(`${c} stalls, then the handler throws: the slot is released before the command settles`, async () => {
      let release!: () => void;
      const stalled = new Promise<void>((r) => {
        release = r;
      });
      let activations = 0;
      const sent: string[] = [];
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (/\/jobs\/activation\b/.test(url)) {
          activations++;
          return new Response(JSON.stringify({ jobs: activations === 1 ? [job] : [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        for (const k of COMMANDS) {
          if (PATHS[k].test(url)) {
            sent.push(k);
            await stalled;
            return new Response(null, { status: 204 });
          }
        }
        return new Response(null, { status: 204 });
      });
      const client = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
        } as any,
        fetch: fetchMock as unknown as typeof fetch,
      } as any);
      let threw = false;
      const worker = client.createJobWorker({
        jobType: 'test-task',
        maxParallelJobs: 1,
        pollIntervalMs: 5,
        jobHandler: async (j: any) => {
          void send(j, c).catch(() => {});
          threw = true;
          throw new Error('boom while command stalls');
        },
      });
      const deadline = Date.now() + 5000;
      while (
        !(threw && sent.length === 1 && worker.activeJobs === 0 && activations > 1) &&
        Date.now() < deadline
      )
        await new Promise((r) => setTimeout(r, 5));
      expect(worker.activeJobs).toBe(0);
      expect(activations).toBeGreaterThan(1);
      release();
      await worker.stopGracefully({ waitUpToMs: 2000 });
      await new Promise((r) => setTimeout(r, 50));
      expect(sent).toEqual([c]);
    });
  }
});

describe('JobWorker: the automatic failJob alone holds the slot until it settles', () => {
  it('a throw with no handler command keeps the slot while the automatic failJob stalls', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((r) => {
      release = r;
    });
    let activations = 0;
    const sent: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (/\/jobs\/activation\b/.test(url)) {
        activations++;
        return new Response(JSON.stringify({ jobs: activations === 1 ? [job] : [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (PATHS.fail.test(url)) {
        sent.push('fail');
        await stalled;
      }
      return new Response(null, { status: 204 });
    });
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      } as any,
      fetch: fetchMock as unknown as typeof fetch,
    } as any);
    const worker = client.createJobWorker({
      jobType: 'test-task',
      maxParallelJobs: 1,
      pollIntervalMs: 5,
      jobHandler: async () => {
        throw new Error('boom, no command');
      },
    });
    const deadline = Date.now() + 5000;
    while (sent.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    // Give the worker ample polling opportunity: the slot must stay held meanwhile.
    await new Promise((r) => setTimeout(r, 100));
    expect(sent).toEqual(['fail']);
    expect(worker.activeJobs).toBe(1);
    expect(activations).toBe(1);
    release();
    await worker.stopGracefully({ waitUpToMs: 2000 });
    expect(worker.activeJobs).toBe(0);
  });
});

describe('JobWorker: stopGracefully waits for background settlements', () => {
  for (const c of COMMANDS) {
    it(`${c} in flight when the handler throws: stopGracefully resolves after it settles`, async () => {
      const { client, sent } = makeServer(204, 300);
      let settled = false;
      const worker = client.createJobWorker({
        jobType: 'test-task',
        maxParallelJobs: 1,
        pollIntervalMs: 5,
        jobHandler: async (j: any) => {
          try {
            void send(j, c).catch(() => {});
            throw new Error('boom after command');
          } finally {
            settled = true;
          }
        },
      });
      const deadline = Date.now() + 5000;
      while (!settled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      const { timedOut } = await worker.stopGracefully({ waitUpToMs: 5000 });
      expect(timedOut).toBe(false);
      expect(sent).toContain(c);
    });
  }
});
