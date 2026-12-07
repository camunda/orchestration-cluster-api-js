import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';

/**
 * Unit tests for ThreadedJobWorker.
 *
 * These tests use a mock fetch to intercept activateJobs and other API calls,
 * avoiding any real server dependency. The thread pool is kept small (1 thread)
 * for determinism.
 *
 * Note: Tests spawn worker threads that load the compiled dist/threadWorkerEntry.js,
 * so a build must have been run at least once before these tests can pass.
 */

const describeIf = describe;

function mockFetch(handlers: Record<string, (req: Request) => Promise<Response>>) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method || 'GET';
    for (const [pattern, handler] of Object.entries(handlers)) {
      if (url.includes(pattern)) return handler(new Request(url, init));
    }
    return new Response(JSON.stringify({ error: `No mock for ${method} ${url}` }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

function createMockJob(overrides: Record<string, unknown> = {}) {
  return {
    jobKey: 'test-job-1',
    type: 'test-task',
    processInstanceKey: 'pi-1',
    processDefinitionKey: 'pd-1',
    bpmnProcessId: 'test-process',
    processDefinitionVersion: 1,
    elementId: 'task-1',
    elementInstanceKey: 'ei-1',
    retries: 3,
    deadline: new Date(Date.now() + 30000).toISOString(),
    variables: { orderId: '123', amount: 42 },
    customHeaders: {},
    worker: 'test-worker',
    tenantId: '<default>',
    ...overrides,
  };
}

describeIf('ThreadedJobWorker', () => {
  let worker: ThreadedJobWorker | null = null;

  afterEach(async () => {
    if (worker && !worker.stopped) {
      await worker.stopGracefully({ waitUpToMs: 2000 });
    }
    worker = null;
  });

  it('creates a threaded worker via createThreadedJobWorker', async () => {
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({}) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: false,
      threadPoolSize: 1,
    });

    expect(worker).toBeInstanceOf(ThreadedJobWorker);
    expect(worker.name).toMatch(/^threaded-worker-test-task-/);
    await worker.ready;
    expect(worker.poolSize).toBe(1);
    expect(worker.stopped).toBe(false);
    expect(worker.activeJobs).toBe(0);
  });

  it('is returned by getWorkers()', () => {
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({}) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: false,
      threadPoolSize: 1,
    });

    const workers = client.getWorkers();
    expect(workers).toHaveLength(1);
    expect(workers[0]).toBe(worker);
  });

  it('stopAllWorkers() stops threaded workers', () => {
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({}) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: false,
      threadPoolSize: 1,
    });

    client.stopAllWorkers();
    expect(worker.stopped).toBe(true);
  });

  it('activates jobs, dispatches to thread, and completes via proxy', async () => {
    let activateCallCount = 0;
    let completeCallCount = 0;
    const completedJobKeys: string[] = [];

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, _init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(JSON.stringify({ jobs: [createMockJob()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/completion')) {
          completeCallCount++;
          completedJobKeys.push('test-job-1');
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    // Wait for the job to be processed
    await waitFor(() => completeCallCount >= 1, 10000);

    expect(activateCallCount).toBeGreaterThanOrEqual(1);
    expect(completeCallCount).toBe(1);
    expect(completedJobKeys).toContain('test-job-1');
  });

  it('handler can call client methods (publishMessage) via proxy', async () => {
    let activateCallCount = 0;
    let publishMessageCalled = false;
    let completeCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({
        '/v2/jobs/activation': async () => {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(JSON.stringify({ jobs: [createMockJob()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        '/v2/messages/publication': async () => {
          publishMessageCalled = true;
          return new Response(JSON.stringify({ messageKey: 'msg-1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        '/v2/jobs/test-job-1/completion': async () => {
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-with-client.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => completeCount >= 1, 10000);

    expect(publishMessageCalled).toBe(true);
    expect(completeCount).toBe(1);
  });

  it('handler that fails a job sends failure via proxy', async () => {
    let activateCallCount = 0;
    let failCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({
        '/v2/jobs/activation': async () => {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(JSON.stringify({ jobs: [createMockJob()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        '/v2/jobs/test-job-1/failure': async () => {
          failCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-fail.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => failCount >= 1, 10000);

    expect(failCount).toBe(1);
  });

  it('sends no automatic failJob when the handler failed the job, then threw (#753)', async () => {
    const failBodies: any[] = [];
    let activateCallCount = 0;
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          const jobs = activateCallCount === 1 ? [createMockJob()] : [];
          return new Response(JSON.stringify({ jobs }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/failure')) {
          const rawBody = init?.body
            ? (init.body as string)
            : input instanceof Request
              ? await input.text()
              : '{}';
          failBodies.push(JSON.parse(rawBody || '{}'));
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), { status: 500 });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-fail-then-throw.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => failBodies.length >= 1, 10000);
    await worker.stopGracefully({ waitUpToMs: 2000 });

    expect(failBodies).toHaveLength(1);
    expect(failBodies[0].errorMessage).toBe('handler-sent failure');
  });

  for (const mode of ['circular', 'function']) {
    it(`unsendable (${mode}) complete then throw: the automatic failJob is still sent (#753)`, async () => {
      const failBodies: any[] = [];
      let activateCallCount = 0;
      const client = createCamundaClient({
        config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/v2/jobs/activation')) {
            activateCallCount++;
            const jobs =
              activateCallCount === 1 ? [{ ...createMockJob(), variables: { mode } }] : [];
            return new Response(JSON.stringify({ jobs }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.includes('/v2/jobs/test-job-1/failure')) {
            const rawBody = init?.body
              ? (init.body as string)
              : input instanceof Request
                ? await input.text()
                : '{}';
            failBodies.push(JSON.parse(rawBody || '{}'));
            return new Response(null, { status: 204 });
          }
          return new Response(JSON.stringify({ error: `No mock for ${url}` }), { status: 500 });
        }) as any,
      });

      worker = client.createThreadedJobWorker({
        jobType: 'test-task',
        handlerModule: path.join(
          __dirname,
          'fixtures/threaded-handler-unsendable-complete-then-throw.js'
        ),
        maxParallelJobs: 1,
        jobTimeoutMs: 30000,
        autoStart: true,
        threadPoolSize: 1,
      });

      await waitFor(() => failBodies.length >= 1, 10000);
      await worker.stopGracefully({ waitUpToMs: 2000 });

      expect(failBodies).toHaveLength(1);
    });
  }

  // Each terminal-command sequence the threaded worker must resolve to exactly the right
  // broker commands (#753): a sendable command is sent, a provably unsent one does not
  // suppress the automatic failJob, and an unsendable one does not shadow a later valid one.
  const POPULATED_FAIL = {
    retries: 2,
    retryBackOff: 5000,
    variables: { price: '12.5 EUR', n: '1' },
  };
  const terminalCases: Array<{
    mode: string;
    config?: Record<string, string>;
    /** Strict request validation needs a job key that matches the key pattern. */
    jobKey?: string;
    expectCompletions: number;
    expectFailMessages: string[];
    /** HTTP status answering every terminal command (default 204). */
    rejectStatus?: number;
    expectErrors?: number;
    /** Every field expected in the single failJob body (besides errorMessage). */
    expectFailBody?: Record<string, unknown>;
  }> = [
    { mode: 'bigint-complete-then-throw', expectCompletions: 1, expectFailMessages: [] },
    {
      mode: 'invalid-fail-then-throw',
      config: { CAMUNDA_SDK_VALIDATION: 'req:strict,res:none' },
      jobKey: '2251799813685249',
      expectCompletions: 0,
      expectFailMessages: ['thrown after invalid fail'],
    },
    {
      mode: 'unsendable-complete-then-fail',
      expectCompletions: 0,
      expectFailMessages: ['handler fail after unsendable complete'],
    },
    // #763: a command rejected unsent (local validation) never discards a later valid
    // complete, and no automatic failJob follows that settled complete.
    {
      mode: 'invalid-fail-then-complete',
      config: { CAMUNDA_SDK_VALIDATION: 'req:strict,res:none' },
      jobKey: '2251799813685249',
      expectCompletions: 1,
      expectFailMessages: [],
    },
    {
      mode: 'invalid-fail-then-complete-then-throw',
      config: { CAMUNDA_SDK_VALIDATION: 'req:strict,res:none' },
      jobKey: '2251799813685249',
      expectCompletions: 1,
      expectFailMessages: [],
    },
    // A command rejected with an HTTP response was sent: no automatic failJob follows.
    {
      mode: 'rejected-complete-then-throw',
      rejectStatus: 400,
      expectCompletions: 1,
      expectFailMessages: [],
    },
    {
      mode: 'rejected-fail-then-throw',
      rejectStatus: 400,
      expectCompletions: 0,
      expectFailMessages: ['rejected fail'],
    },
    {
      mode: 'rejected-error-then-throw',
      rejectStatus: 400,
      expectCompletions: 0,
      expectFailMessages: [],
      expectErrors: 1,
    },
    // Uncloneable JobFailureError options never discard a queued complete.
    {
      mode: 'complete-then-throw-uncloneable-failure',
      expectCompletions: 1,
      expectFailMessages: [],
    },
    {
      mode: 'throw-uncloneable-failure',
      expectCompletions: 0,
      expectFailMessages: ['uncloneable failure options'],
    },
    // Populated JobFailureError options travel through the real thread plumbing as wire
    // JSON (prototype toJSON and BigInt preserved), also after a command rejected unsent.
    {
      mode: 'throw-populated-failure',
      expectCompletions: 0,
      expectFailMessages: ['populated failure'],
      expectFailBody: POPULATED_FAIL,
    },
    {
      mode: 'invalid-fail-then-throw-populated-failure',
      config: { CAMUNDA_SDK_VALIDATION: 'req:strict,res:none' },
      jobKey: '2251799813685249',
      expectCompletions: 0,
      expectFailMessages: ['populated after invalid fail'],
      expectFailBody: POPULATED_FAIL,
    },
  ];
  for (const tc of terminalCases) {
    it(`terminal command sequence '${tc.mode}' sends the right broker commands (#753)`, async () => {
      const failBodies: any[] = [];
      const completionBodies: string[] = [];
      const errorBodies: string[] = [];
      const reply = () =>
        tc.rejectStatus
          ? new Response(JSON.stringify({ title: 'Bad Request', status: tc.rejectStatus }), {
              status: tc.rejectStatus,
              headers: { 'Content-Type': 'application/problem+json' },
            })
          : new Response(null, { status: 204 });
      let activateCallCount = 0;
      const readBody = async (input: RequestInfo | URL, init?: RequestInit) =>
        init?.body ? (init.body as string) : input instanceof Request ? await input.text() : '';
      const client = createCamundaClient({
        config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080', ...(tc.config ?? {}) } as any,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.includes('/v2/jobs/activation')) {
            activateCallCount++;
            const jobs =
              activateCallCount === 1
                ? [
                    {
                      ...createMockJob(tc.jobKey ? { jobKey: tc.jobKey } : {}),
                      variables: { mode: tc.mode },
                    },
                  ]
                : [];
            return new Response(JSON.stringify({ jobs }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          const key = tc.jobKey ?? 'test-job-1';
          if (url.includes(`/v2/jobs/${key}/failure`)) {
            failBodies.push(JSON.parse((await readBody(input, init)) || '{}'));
            return reply();
          }
          if (url.includes(`/v2/jobs/${key}/completion`)) {
            completionBodies.push(await readBody(input, init));
            return reply();
          }
          if (url.includes(`/v2/jobs/${key}/error`)) {
            errorBodies.push(await readBody(input, init));
            return reply();
          }
          return new Response(JSON.stringify({ error: `No mock for ${url}` }), { status: 500 });
        }) as any,
      });

      worker = client.createThreadedJobWorker({
        jobType: 'test-task',
        handlerModule: path.join(__dirname, 'fixtures/threaded-handler-terminal-modes.js'),
        maxParallelJobs: 1,
        jobTimeoutMs: 30000,
        autoStart: true,
        threadPoolSize: 1,
      });

      await waitFor(
        () =>
          completionBodies.length >= tc.expectCompletions &&
          failBodies.length >= tc.expectFailMessages.length &&
          errorBodies.length >= (tc.expectErrors ?? 0) &&
          completionBodies.length + failBodies.length + errorBodies.length > 0,
        4000
      ).catch(() => undefined);
      // Let any stray follow-up command land before asserting there is none.
      await new Promise((r) => setTimeout(r, 200));
      await worker.stopGracefully({ waitUpToMs: 2000 });

      expect(completionBodies).toHaveLength(tc.expectCompletions);
      if (tc.mode === 'bigint-complete-then-throw') {
        expect(JSON.parse(completionBodies[0]).variables).toEqual({ amount: '42' });
      }
      expect(failBodies.map((b) => b.errorMessage)).toEqual(tc.expectFailMessages);
      expect(errorBodies).toHaveLength(tc.expectErrors ?? 0);
      if (tc.expectFailBody) {
        const { errorMessage: _m, ...rest } = failBodies[0];
        expect(rest).toEqual(tc.expectFailBody);
      }
    });
  }

  it('a stalled completion after a handler error does not hold the permit (#753)', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((r) => {
      release = r;
    });
    let activateCallCount = 0;
    let completions = 0;
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          const jobs =
            activateCallCount === 1
              ? [{ ...createMockJob(), variables: { mode: 'bigint-complete-then-throw' } }]
              : [];
          return new Response(JSON.stringify({ jobs }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/completion')) {
          completions++;
          await stalled;
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 204 });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-terminal-modes.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => completions === 1 && worker!.activeJobs === 0, 10000);
    expect(worker!.activeJobs).toBe(0);
    release();
    await worker.stopGracefully({ waitUpToMs: 2000 });
  });

  it('graceful stop waits for active jobs', async () => {
    let activateCallCount = 0;
    let completeCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({
        '/v2/jobs/activation': async () => {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(JSON.stringify({ jobs: [createMockJob()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        '/v2/jobs/test-job-1/completion': async () => {
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    // Wait for job to be dispatched
    await waitFor(() => completeCount >= 1, 10000);

    const result = await worker.stopGracefully({ waitUpToMs: 3000 });
    expect(result.timedOut).toBe(false);
    expect(result.remainingJobs).toBe(0);
    expect(worker.stopped).toBe(true);
  });

  it('forwards result payload to completion request body', async () => {
    let activateCallCount = 0;
    let completionBody: unknown;
    let completeCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(JSON.stringify({ jobs: [createMockJob()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/completion')) {
          const rawBody = init?.body
            ? (init.body as string)
            : input instanceof Request
              ? await input.text()
              : '{}';
          completionBody = JSON.parse(rawBody || '{}');
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete-with-result.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => completeCount >= 1, 10000);

    expect(completeCount).toBe(1);
    expect(completionBody).toMatchObject({
      variables: { processed: true },
      result: {
        type: 'userTask',
        corrections: { assignee: 'corrected-user', priority: 80 },
      },
    });
  });

  it('omits result from completion request when handler does not pass one', async () => {
    let activateCallCount = 0;
    let completionBody: unknown;
    let completeCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(JSON.stringify({ jobs: [createMockJob()] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/completion')) {
          const rawBody = init?.body
            ? (init.body as string)
            : input instanceof Request
              ? await input.text()
              : '{}';
          completionBody = JSON.parse(rawBody || '{}');
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => completeCount >= 1, 10000);

    expect(completeCount).toBe(1);
    expect(completionBody).not.toHaveProperty('result');
  });

  it('sends withLease: true in the threaded activation body when configured', async () => {
    let activationBody: any;
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          if (activationBody === undefined) {
            const rawBody = init?.body
              ? (init.body as string)
              : input instanceof Request
                ? await input.text()
                : '{}';
            activationBody = JSON.parse(rawBody || '{}');
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
      withLease: true,
    });

    await waitFor(() => activationBody !== undefined, 10000);
    expect(activationBody.withLease).toBe(true);
  });

  it('omits withLease from the threaded activation body by default', async () => {
    let activationBody: any;
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          if (activationBody === undefined) {
            const rawBody = init?.body
              ? (init.body as string)
              : input instanceof Request
                ? await input.text()
                : '{}';
            activationBody = JSON.parse(rawBody || '{}');
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => activationBody !== undefined, 10000);
    expect(activationBody).not.toHaveProperty('withLease');
  });

  it('threads jobLeaseToken into the completion request via the thread proxy for a leased job', async () => {
    let activateCallCount = 0;
    let completionBody: any;
    let completeCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(
              JSON.stringify({ jobs: [createMockJob({ jobLeaseToken: 'lease-thread' })] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/completion')) {
          const rawBody = init?.body
            ? (init.body as string)
            : input instanceof Request
              ? await input.text()
              : '{}';
          completionBody = JSON.parse(rawBody || '{}');
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
      withLease: true,
    });

    await waitFor(() => completeCount >= 1, 10000);
    expect(completionBody).toMatchObject({ jobLeaseToken: 'lease-thread' });
  });

  it('omits jobLeaseToken from the completion request via the thread proxy for an unleased job', async () => {
    let activateCallCount = 0;
    let completionBody: any;
    let completeCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(
              JSON.stringify({ jobs: [createMockJob({ jobLeaseToken: null })] }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }
            );
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/completion')) {
          const rawBody = init?.body
            ? (init.body as string)
            : input instanceof Request
              ? await input.text()
              : '{}';
          completionBody = JSON.parse(rawBody || '{}');
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
    });

    await waitFor(() => completeCount >= 1, 10000);
    expect(completionBody).not.toHaveProperty('jobLeaseToken');
  });

  it('exposes pool stats', async () => {
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({}) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 4,
      jobTimeoutMs: 30000,
      autoStart: false,
      threadPoolSize: 2,
    });

    await worker.ready;
    expect(worker.poolSize).toBe(2);
    expect(worker.busyThreads).toBe(0);
    expect(worker.activeJobs).toBe(0);
  });

  it('forwards jobLeaseToken to the failure request when a thread handler throws (onError path)', async () => {
    let activateCallCount = 0;
    let failureBody: any;
    let failCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v2/jobs/activation')) {
          activateCallCount++;
          if (activateCallCount === 1) {
            return new Response(
              JSON.stringify({ jobs: [createMockJob({ jobLeaseToken: 'lease-thread' })] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ jobs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v2/jobs/test-job-1/failure')) {
          const rawBody = init?.body
            ? (init.body as string)
            : input instanceof Request
              ? await input.text()
              : '{}';
          failureBody = JSON.parse(rawBody || '{}');
          failCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: `No mock for ${url}` }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-throw.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
      withLease: true,
    });

    await waitFor(() => failCount >= 1, 10000);
    expect(failureBody).toMatchObject({ jobLeaseToken: 'lease-thread' });
  });

  it('stops (no further activation) on a terminal PresentWhenUnsupportedError from a tokenless leased activation', async () => {
    let activateCallCount = 0;
    let completeCount = 0;
    let failCount = 0;

    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' },
      fetch: mockFetch({
        '/v2/jobs/activation': async () => {
          activateCallCount++;
          // withLease was requested but the (older) server returns a job with no
          // jobLeaseToken — the generated guard throws PresentWhenUnsupportedError,
          // which is terminal: the worker must stop rather than poll forever.
          return new Response(JSON.stringify({ jobs: [createMockJob({ jobLeaseToken: null })] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        '/v2/jobs/test-job-1/completion': async () => {
          completeCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        '/v2/jobs/test-job-1/failure': async () => {
          failCount++;
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }) as any,
    });

    worker = client.createThreadedJobWorker({
      jobType: 'test-task',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 30000,
      autoStart: true,
      threadPoolSize: 1,
      withLease: true,
    });

    // The worker must stop on the terminal fault.
    await waitFor(() => worker!.stopped, 10000);

    // Give any (erroneously) scheduled re-poll a chance to fire, then assert the
    // worker made exactly one activation attempt and never dispatched the job.
    const attemptsAtStop = activateCallCount;
    await new Promise((r) => setTimeout(r, 500));
    expect(activateCallCount).toBe(attemptsAtStop);
    expect(attemptsAtStop).toBe(1);
    expect(completeCount).toBe(0);
    expect(failCount).toBe(0);
  });
});

// Utility: wait for a condition or timeout
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!condition()) {
    throw new Error(`waitFor timed out after ${timeoutMs}ms`);
  }
}
