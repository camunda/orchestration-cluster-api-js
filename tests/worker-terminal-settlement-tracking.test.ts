import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { createClientProxy, installClientCallHandler } from '../src/runtime/clientProxy';
import { runTerminalAction, terminalState } from '../src/runtime/jobActions';

/**
 * Issue #763 — terminal commands are tracked on every handler exit path, and direct
 * client calls from a threaded handler share the activation's terminal state machine.
 */

const json = (s: number, body: unknown) =>
  new Response(s === 204 ? null : JSON.stringify(body), {
    status: s,
    headers: { 'Content-Type': 'application/json' },
  });

const activatedJob = {
  jobKey: '2251799813685249',
  type: 't',
  processInstanceKey: '2251799813685250',
  processDefinitionKey: '2251799813685251',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'e',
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

describe('JobWorker: stopGracefully waits for un-awaited terminal commands', () => {
  // Every handler exit: normal return, and a throw classified as a job-command failure.
  for (const exit of ['returns', 'throws a job-command failure'] as const) {
    it(`handler ${exit} with a completion still in flight`, async () => {
      let releaseCompletion!: () => void;
      const completionGate = new Promise<void>((r) => (releaseCompletion = r));
      let completionReceived!: () => void;
      const completionSeen = new Promise<void>((r) => (completionReceived = r));
      let completionDone = false;
      let activated = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (/\/jobs\/activation\b/.test(url)) {
          const jobs = activated ? [] : [activatedJob];
          activated = true;
          return json(200, { jobs });
        }
        if (/\/completion$/.test(url)) {
          completionReceived();
          await completionGate;
          completionDone = true;
          return json(204, null);
        }
        return json(204, null);
      });
      let handlerSettled!: () => void;
      const settled = new Promise<void>((r) => (handlerSettled = r));
      const client = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
        } as any,
        fetch: fetchMock as unknown as typeof fetch,
        log: { level: 'silent' },
      } as any);
      const worker = client.createJobWorker({
        jobType: 't',
        maxParallelJobs: 1,
        pollIntervalMs: 5,
        jobHandler: async (job) => {
          try {
            const pending = job.complete();
            await completionSeen; // on the wire and stalled
            if (exit === 'returns') {
              void pending.catch(() => undefined);
              return undefined as any;
            }
            pending.catch(() => undefined);
            throw Object.assign(new Error('HTTP 404'), { status: 404 });
          } finally {
            handlerSettled();
          }
        },
      });
      await settled;
      const stopping = worker.stopGracefully({ waitUpToMs: 5000, checkIntervalMs: 5 });
      await new Promise((r) => setTimeout(r, 30));
      // Still waiting for the stalled completion: shutdown must not abandon it.
      let stopped = false;
      void stopping.then(() => (stopped = true));
      await new Promise((r) => setTimeout(r, 0));
      expect(stopped).toBe(false);
      releaseCompletion();
      const res = await stopping;
      expect(completionDone).toBe(true);
      expect(res.timedOut).toBe(false);
    });
  }
});

describe('threaded handler: direct client calls share the activation ledger', () => {
  const setup = (client: any, ledger: object) => {
    const { port1, port2 } = new MessageChannel();
    installClientCallHandler(port1, client, { jobKey: '1', terminalLedger: ledger });
    return {
      proxy: createClientProxy(port2) as any,
      close: () => {
        port1.close();
        port2.close();
      },
    };
  };

  it('a queued fail does not follow an awaited direct completeJob', async () => {
    const client = { completeJob: vi.fn(async () => undefined) };
    const ledger = {};
    const { proxy, close } = setup(client, ledger);
    await proxy.completeJob({ jobKey: '1' });
    expect(terminalState(ledger)).toBe('settled');
    const send = vi.fn(async () => undefined);
    expect(await runTerminalAction(ledger, 'fail', send)).toBe('skipped');
    expect(send).not.toHaveBeenCalled();
    close();
  });

  it('a direct command after an outcome-unknown one is not sent; metadata is preserved', async () => {
    const client = {
      completeJob: vi.fn(async () => {
        throw Object.assign(new Error('reset'), {
          outcomeUnknown: true,
          operationId: 'completeJob',
        });
      }),
      failJob: vi.fn(async () => undefined),
    };
    const ledger = {};
    const { proxy, close } = setup(client, ledger);
    const err = await proxy.completeJob({ jobKey: '1' }).catch((e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.outcomeUnknown).toBe(true);
    await proxy.failJob({ jobKey: '1', errorMessage: 'x' });
    expect(client.failJob).not.toHaveBeenCalled();
    close();
  });

  it('calls for other jobs stay independent of this activation', async () => {
    const client = { completeJob: vi.fn(async () => undefined) };
    const ledger = {};
    const { proxy, close } = setup(client, ledger);
    await proxy.completeJob({ jobKey: '1' });
    await proxy.completeJob({ jobKey: '2' });
    await proxy.completeJob({ jobKey: '3' });
    expect(client.completeJob).toHaveBeenCalledTimes(3);
    close();
  });
});
