import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';

/**
 * #938 (follow-up to #929): when a handler throws while an HTTP response for a terminal
 * command is still held open, the catch path must settle the handler and release the
 * concurrency permit without waiting for that response. Covered for every worker kind and
 * every catch path that can see a gated response: the in-process JobWorker (handler left a
 * command in flight, then threw) and the ThreadedJobWorker (thread reports an error, or a
 * handler error alongside terminal commands to fire). Reverting any catch path to await the
 * gated call keeps `activeJobs` at 1 until the gate opens, which these tests detect.
 */

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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

describe('JobWorker catch path with a gated HTTP response (#938)', () => {
  for (const command of ['complete', 'fail', 'error'] as const) {
    it(`handler starts job.${command}() (response held open), then throws`, async () => {
      const gate = deferred();
      const reached = deferred();
      let gateOpened = false;
      let activated = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (/\/jobs\/activation\b/.test(url)) {
          const jobs = activated ? [] : [activatedJob];
          activated = true;
          return json(200, { jobs });
        }
        if (/\/(completion|failure|error)$/.test(url)) {
          reached.resolve();
          await gate.promise;
          gateOpened = true;
          return json(204, null);
        }
        return json(204, null);
      });
      const client = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
        } as any,
        fetch: fetchMock as unknown as typeof fetch,
        log: { level: 'silent' },
      } as any);
      const handlerSettled = deferred();
      const worker = client.createJobWorker({
        jobType: 't',
        maxParallelJobs: 1,
        pollIntervalMs: 60_000,
        jobHandler: async (job: any) => {
          try {
            const pending =
              command === 'complete'
                ? job.complete()
                : command === 'fail'
                  ? job.fail({ errorMessage: 'x' })
                  : job.error({ errorCode: 'E' });
            pending.catch(() => undefined);
            await reached.promise; // on the wire, response held open
            throw new Error('handler boom');
          } finally {
            handlerSettled.resolve();
          }
        },
      } as any);
      try {
        await handlerSettled.promise;
        await vi.waitFor(() => expect(worker.activeJobs).toBe(0));
        expect(gateOpened, 'permit released before the gated response completed').toBe(false);
      } finally {
        gate.resolve();
        await worker.stopGracefully({ waitUpToMs: 5000, checkIntervalMs: 5 });
      }
      expect(gateOpened).toBe(true);
    });
  }
});

describe('ThreadedJobWorker catch path with a gated HTTP response (#938)', () => {
  const quiet: any = {
    level: () => 'error',
    scope: () => quiet,
    silly: () => undefined,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  function setup(report: (cb: any) => void) {
    const gate = deferred();
    const reached = deferred();
    let gateOpened = false;
    const gated = () => {
      reached.resolve();
      return gate.promise.then(() => {
        gateOpened = true;
        return {};
      });
    };
    const client: any = {
      logger: () => quiet,
      failJob: gated,
      completeJob: gated,
      activateJobs: async () => ({ jobs: [] }),
      clock: { sleep: async () => undefined, now: () => Date.now() },
      random: { next: () => 0.5 },
    };
    const pool: any = {
      ready: Promise.resolve(),
      size: 1,
      busyCount: 0,
      idleCount: 1,
      onThreadReady: undefined,
      getIdleWorker: () => ({ id: 1 }),
      dispatch: (_pw: any, _job: any, _h: any, cb: any) => {
        report(cb);
      },
    };
    const worker = new ThreadedJobWorker(client, pool, {
      jobType: 'gated-catch',
      handlerModule: '/dev/null',
      maxParallelJobs: 1,
      pollIntervalMs: 60_000,
      autoStart: false,
    } as any) as any;
    return {
      worker,
      gate,
      reached,
      opened: () => gateOpened,
    };
  }

  const cases: Array<[string, (cb: any) => void]> = [
    [
      'thread reports a handler error (automatic failJob held open)',
      (cb) => cb.onError(new Error('handler boom')),
    ],
    [
      'handler error alongside a terminal command (completeJob held open)',
      (cb) =>
        cb.onComplete(undefined, 'handler boom', [
          { method: 'completeJob', args: [{ jobKey: '1', variables: {} }] },
        ]),
    ],
  ];

  for (const [name, report] of cases) {
    it(name, async () => {
      const { worker, gate, reached, opened } = setup(report);
      worker._activation.reserve(1);
      worker._handleJob({ jobKey: '1', retries: 3, variables: {}, customHeaders: {} });
      await reached.promise;
      await vi.waitFor(() => expect(worker.activeJobs).toBe(0));
      expect(opened(), 'permit released before the gated response completed').toBe(false);
      gate.resolve();
      await Promise.all([...worker._backgroundSettlements]);
      expect(opened()).toBe(true);
    });
  }
});
