import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient, JobFailureError } from '../src';
import { enrichActivatedJob } from '../src/runtime/jobActions';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';
import { createJobProxy } from '../src/runtime/threadJobProxy';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #856 — every hand-written job surface (job.complete / job.fail / job.error helpers,
 * in-process and threaded, and a thrown JobFailureError on every worker) must carry EVERY
 * property of its spec request schema, except `jobLeaseToken`, which the runtime injects.
 *
 * The property lists are read from the bundled spec: a property added to one of these
 * schemas fails this test until it has a sample value below and the surfaces carry it.
 */

const spec = JSON.parse(
  readFileSync(join(__dirname, '..', 'external-spec/bundled/rest-api.bundle.json'), 'utf8')
);
const RUNTIME_OWNED = new Set(['jobLeaseToken']);
function specFields(schema: string): string[] {
  const props = spec.components?.schemas?.[schema]?.properties;
  if (!props) throw new Error(`schema ${schema} not found in the bundled spec`);
  return Object.keys(props).filter((k) => !RUNTIME_OWNED.has(k));
}

/** Sample values per spec property. A new spec property must be added here. */
const SAMPLES: Record<string, unknown> = {
  errorMessage: 'boom',
  errorCode: 'E_CODE',
  retries: 7,
  retryBackOff: 1234,
  variables: { v: 1 },
  result: { type: 'userTask', denied: true, deniedReason: 'no' },
  businessId: 'order-42',
};
function sampleBody(schema: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const f of specFields(schema)) {
    if (!(f in SAMPLES)) {
      throw new Error(
        `${schema}.${f} has no sample value: add it to SAMPLES and make every job surface carry it`
      );
    }
    body[f] = SAMPLES[f];
  }
  return body;
}

function expectCarries(sent: Record<string, unknown>, schema: string) {
  for (const f of specFields(schema)) {
    expect(sent, `${schema}.${f}`).toHaveProperty(f, SAMPLES[f]);
  }
}

/** Split a complete body into the helper's positional form. */
function completeArgs(body: Record<string, unknown>) {
  const { variables, result, ...options } = body;
  return [variables, result, options] as const;
}

const rawJob = () =>
  ({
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
  }) as any;

const silentLog: any = {
  level: () => 'info',
  scope: () => silentLog,
  silly() {},
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

describe('job helpers carry every spec request property (in-process)', () => {
  const sent: Record<string, any> = {};
  const client: any = {
    completeJob: async (r: any) => void (sent.completeJob = r),
    failJob: async (r: any) => void (sent.failJob = r),
    throwJobError: async (r: any) => void (sent.throwJobError = r),
  };

  it('job.complete(variables, result, options)', async () => {
    const job = enrichActivatedJob(rawJob(), client, silentLog);
    await job.complete(...(completeArgs(sampleBody('JobCompletionRequest')) as [any, any, any]));
    expectCarries(sent.completeJob, 'JobCompletionRequest');
  });
  it('job.fail(body)', async () => {
    const job = enrichActivatedJob(rawJob(), client, silentLog);
    await job.fail(sampleBody('JobFailRequest'));
    expectCarries(sent.failJob, 'JobFailRequest');
  });
  it('job.error(body)', async () => {
    const job = enrichActivatedJob(rawJob(), client, silentLog);
    await job.error(sampleBody('JobErrorRequest') as any);
    expectCarries(sent.throwJobError, 'JobErrorRequest');
  });
});

describe('job helpers carry every spec request property (worker thread proxy)', () => {
  const sentBy = (job: any, method: string) =>
    job._terminalActions.find((a: any) => a.method === method).args[0];

  it('job.complete(variables, result, options)', async () => {
    const job = createJobProxy(rawJob(), {});
    await job.complete(...completeArgs(sampleBody('JobCompletionRequest')));
    expectCarries(sentBy(job, 'completeJob'), 'JobCompletionRequest');
  });
  it('job.fail(body)', async () => {
    const job = createJobProxy(rawJob(), {});
    await job.fail(sampleBody('JobFailRequest'));
    expectCarries(sentBy(job, 'failJob'), 'JobFailRequest');
  });
  it('job.error(body)', async () => {
    const job = createJobProxy(rawJob(), {});
    await job.error(sampleBody('JobErrorRequest'));
    expectCarries(sentBy(job, 'throwJobError'), 'JobErrorRequest');
  });
});

function failureError(): JobFailureError {
  const { errorMessage, ...options } = sampleBody('JobFailRequest');
  return new JobFailureError(String(errorMessage), options);
}

describe('a thrown JobFailureError carries every spec failure property', () => {
  it('JobWorker (REST): the automatic failJob sends the error options', async () => {
    let failBody: any;
    let activated = false;
    const json = (s: number, body: unknown) =>
      new Response(s === 204 ? null : JSON.stringify(body), {
        status: s,
        headers: { 'Content-Type': 'application/json' },
      });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : undefined;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/\/jobs\/activation\b/.test(url)) {
        const jobs = activated ? [] : [rawJob()];
        activated = true;
        return json(200, { jobs });
      }
      if (/\/failure$/.test(url)) {
        failBody = JSON.parse(req ? await req.text() : String(init?.body));
      }
      return json(204, null);
    });
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
        CAMUNDA_WORKER_TRANSPORT: 'rest',
      } as any,
      fetch: fetchMock as unknown as typeof fetch,
      log: { level: 'silent' },
    } as any);
    const worker = client.createJobWorker({
      jobType: 't',
      maxParallelJobs: 1,
      pollIntervalMs: 5,
      jobHandler: async () => {
        throw failureError();
      },
    });
    await vi.waitFor(() => expect(failBody).toBeDefined(), { timeout: 2000 });
    await worker.stopGracefully({ waitUpToMs: 2000 });
    expectCarries(failBody, 'JobFailRequest');
  });

  it('a plain Error still fails with retries - 1', async () => {
    const { autoFailBody } = await import('../src/runtime/jobActions');
    expect(autoFailBody({ jobKey: '1', retries: 3 }, 'x')).toEqual({
      jobKey: '1',
      errorMessage: 'x',
      retries: 2,
    });
  });

  it.each([-1, 1.5, Number.NaN, 0, 7])(
    'an explicit retries of %d is sent as given, like job.fail()',
    async (retries) => {
      const { autoFailBody } = await import('../src/runtime/jobActions');
      expect(autoFailBody({ jobKey: '1', retries: 3 }, 'x', { retries }).retries).toBe(retries);
    }
  );

  it('failure options without retries get the default', async () => {
    const { autoFailBody } = await import('../src/runtime/jobActions');
    for (const options of [{ retryBackOff: 5 }, { retries: undefined }])
      expect(autoFailBody({ jobKey: '1', retries: 3 }, 'x', options).retries).toBe(2);
  });

  const threadedWorker = (dispatch: (cb: any) => void) => {
    const failed: any[] = [];
    const client: any = {
      logger: () => silentLog,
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
      dispatch: (_pw: any, _d: any, _m: any, cb: any) => dispatch(cb),
    };
    const worker: any = new ThreadedJobWorker(client, pool, {
      jobType: 't',
      handlerModule: '/dev/null',
      maxParallelJobs: 1,
      pollIntervalMs: 10_000,
      autoStart: false,
    } as any);
    worker._activation.reserve(1);
    worker._handleJob(rawJob());
    return failed;
  };

  it('ThreadedJobWorker: options survive the thread boundary (handler threw)', async () => {
    const { jobFailureOptionsOf, withJobFailureOptions } = await import(
      '../src/runtime/jobFailure'
    );
    const err = failureError();
    // What the thread posts, structured-cloned, then rebuilt by the pool.
    const posted = structuredClone({ error: err.message, failOptions: jobFailureOptionsOf(err) });
    const failed = threadedWorker((cb) =>
      cb.onError(withJobFailureOptions(new Error(posted.error), posted.failOptions))
    );
    await vi.waitFor(() => expect(failed.length).toBe(1));
    expectCarries(failed[0], 'JobFailRequest');
  });

  it('ThreadedJobWorker: options reach the automatic failJob after unsent commands', async () => {
    const { jobFailureOptionsOf } = await import('../src/runtime/jobFailure');
    const err = failureError();
    const failed = threadedWorker((cb) =>
      cb.onComplete(undefined, err.message, undefined, structuredClone(jobFailureOptionsOf(err)))
    );
    await vi.waitFor(() => expect(failed.length).toBe(1));
    expectCarries(failed[0], 'JobFailRequest');
  });
});

/**
 * Falcon (Nano) delivers jobs over a WebSocket and sends commands as frames, falling back to
 * REST for any field a frame cannot carry (`falcon/transport.ts`). Every spec field must
 * survive that routing: a spec-complete body must reach REST intact, never a truncated frame.
 */
describe('#856 Falcon-delivered jobs carry every spec field', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    FakeWebSocket.reset();
    vi.unstubAllGlobals();
  });

  /**
   * Issue #1090: the Falcon job-command frames carry every spec field, so a spec-complete
   * command stays on Falcon. A spec field a frame does not map makes the command fall back to
   * REST, which fails this test: map the field onto the frame (see `falconCommandClient`).
   * The wire name / shape of each field on the frame: the REST `JobResult` union maps onto the
   * engine's snake_case `TaskListenerJobResult` (`taskResult`).
   */
  const WIRE: Record<string, [string, unknown]> = {
    result: ['taskResult', { denied: true, denied_reason: 'no' }],
  };
  function expectFrameCarries(frame: Record<string, unknown>, schema: string) {
    for (const f of specFields(schema)) {
      const [key, value] = WIRE[f] ?? [f, SAMPLES[f]];
      expect(frame, `${schema}.${f}`).toHaveProperty([key], value);
    }
  }

  async function falconRun(handler: (job: any) => any, frameType: string) {
    const restCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/v2/topology')) {
        return new Response(
          JSON.stringify({ brokers: [], nano: { engine: 'nanobpmn', falconPath: '/falcon' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      restCalls.push(url);
      return new Response(null, { status: 204 });
    });
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
      fetch: fetchMock as unknown as typeof fetch,
      log: { level: 'silent' },
    } as any);
    client.createJobWorker({ jobType: 't', maxParallelJobs: 1, jobHandler: handler });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({ type: 'job', job: { ...rawJob(), type: 't' } });
    await vi.waitFor(() => expect(ws.sentOfType(frameType)).toHaveLength(1), { timeout: 2000 });
    client.stopAllWorkers();
    // A spec-complete command goes out as a Falcon frame, never over REST.
    expect(restCalls.filter((u) => /\/jobs\//.test(u))).toEqual([]);
    return ws.sentOfType(frameType)[0];
  }

  it('job.complete() sends every JobCompletionRequest field over Falcon', async () => {
    const frame = await falconRun(
      (job) => job.complete(...completeArgs(sampleBody('JobCompletionRequest'))),
      'completeJob'
    );
    expectFrameCarries(frame, 'JobCompletionRequest');
  });

  it('job.fail() sends every JobFailRequest field over Falcon', async () => {
    const frame = await falconRun((job) => job.fail(sampleBody('JobFailRequest')), 'failJob');
    expectFrameCarries(frame, 'JobFailRequest');
  });

  it('job.error() sends every JobErrorRequest field over Falcon', async () => {
    const frame = await falconRun((job) => job.error(sampleBody('JobErrorRequest')), 'throwError');
    expectFrameCarries(frame, 'JobErrorRequest');
  });

  it('a thrown JobFailureError fails the job over Falcon with every JobFailRequest field', async () => {
    const frame = await falconRun(() => {
      throw failureError();
    }, 'failJob');
    expectFrameCarries(frame, 'JobFailRequest');
  });
});
