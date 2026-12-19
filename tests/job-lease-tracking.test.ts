import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { CamundaEffect, type CamundaEffectClient } from '../src/effect';
import { type Job, runWorkerLoop } from '../src/effect-worker';
import { jobCommandCallOptions } from '../src/runtime/jobActions';
import { JOB_LEASE_HANDLE, JobLeaseRegistry, leaseHandleOf } from '../src/runtime/jobLeaseRegistry';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1010 — job lease (deadline) tracking under the conditions the review of the
 * design note (https://github.com/camunda/orchestration-cluster-api-js/pull/1000) asked to
 * be covered by tests:
 *
 * 1. uncertain retries: the timeout update's own outcome is unknown, or the timeout changes
 *    while an unfenced fail/error is backing off;
 * 2. activation ordering: activations of the same job key settle out of order;
 * 3. each transport: REST and Falcon activations are tracked alike;
 * 4. worker reconfiguration: `configure()` between activation and command keeps tracking.
 *
 * The rule under test: an unfenced (no lease token) failJob/throwJobError retry is bounded
 * by its activation's ORIGINAL deadline. Once that deadline is no longer known to bound the
 * lease (a timeout change, or a newer activation of the same key), the retry is dropped.
 * completeJob is exempt (at-least-once completion, #744).
 */

const JOB_KEY = '2251799813685249';
const DEADLINE_IN = 3_600_000;

type Command = 'fail' | 'error';
const PATHS: Record<Command | 'complete' | 'update', RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
  update: /\/jobs\/\d+$/,
};

const baseJob = () => ({
  jobKey: JOB_KEY,
  type: 'test-task',
  processInstanceKey: '2251799813685250',
  processDefinitionKey: '2251799813685251',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'task-1',
  elementInstanceKey: '2251799813685252',
  retries: 3,
  deadline: Date.now() + DEADLINE_IN,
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
});

const reply = (status: number) =>
  new Response(status === 204 ? null : JSON.stringify({ title: 'X', status }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });

interface Server {
  fetch: typeof fetch;
  /** Number of `command` requests. */
  sent: number;
  /** Number of updateJob requests. */
  updates: number;
}

/**
 * A REST server serving one activation of JOB_KEY. `command` answers `statuses` (the last
 * repeats); updateJob answers `updateStatus`. `beforeFirstReply` runs while the first
 * `command` attempt is in flight, before its response is returned.
 */
function makeServer(
  command: Command | 'complete',
  statuses: number[],
  opts: { updateStatus?: number; beforeFirstReply?: () => Promise<void> } = {}
): Server {
  const server: Server = { fetch: undefined as any, sent: 0, updates: 0 };
  let activated = false;
  server.fetch = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/\/jobs\/activation\b/.test(url)) {
      const jobs = activated ? [] : [baseJob()];
      activated = true;
      return new Response(JSON.stringify({ jobs }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (PATHS[command].test(url)) {
      server.sent++;
      if (server.sent === 1) await opts.beforeFirstReply?.();
      return reply(statuses[Math.min(server.sent - 1, statuses.length - 1)]);
    }
    if (PATHS.update.test(url)) {
      server.updates++;
      return reply(opts.updateStatus ?? 204);
    }
    return reply(204);
  }) as typeof fetch;
  return server;
}

function restClient(server: Server, unfenced: 'off' | 'within-lease' = 'within-lease') {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
    } as any,
    env: {},
    fetch: server.fetch,
    jobCommandRetry: { unfencedFailAndError: unfenced, leaseMarginMs: 0 },
    log: { level: 'silent' },
  } as any);
}

const send = (j: any, command: Command | 'complete') =>
  command === 'complete'
    ? j.complete()
    : command === 'fail'
      ? j.fail({ errorMessage: 'x' })
      : j.error({ errorCode: 'E' });

/** Run one REST Promise worker job through `handler`; resolves once the handler settled. */
async function runWorker(c: any, handler: (j: any) => Promise<unknown>) {
  let settled = false;
  const worker = c.createJobWorker({
    jobType: 'test-task',
    maxParallelJobs: 1,
    pollIntervalMs: 5,
    jobHandler: async (j: any) => {
      try {
        return await handler(j);
      } finally {
        settled = true;
      }
    },
  } as any);
  await vi.waitFor(() => expect(settled).toBe(true), { timeout: 5000 });
  const { timedOut } = await worker.stopGracefully({ waitUpToMs: 5000 });
  expect(timedOut).toBe(false);
}

describe('lease tracking: uncertain retries (REST worker)', () => {
  for (const command of ['fail', 'error'] as Command[]) {
    it(`${command}: an unknown outcome is retried within the original lease`, async () => {
      const server = makeServer(command, [504, 204]);
      await runWorker(restClient(server), (j) => send(j, command));
      expect(server.sent).toBe(2);
    });

    it(`${command}: a timeout update whose outcome is unknown stops the retry`, async () => {
      // The update may or may not have shortened the lease: its outcome is unknown, so the
      // activation's deadline no longer bounds the lease and the retry is dropped.
      const server = makeServer(command, [504, 204], { updateStatus: 504 });
      await runWorker(restClient(server), async (j) => {
        await j.modifyJobTimeout({ newTimeoutMs: 1 }).catch(() => {});
        return send(j, command).catch(() => {});
      });
      expect(server.updates).toBeGreaterThanOrEqual(1);
      expect(server.sent).toBe(1);
    });

    for (const [first, policy] of [
      [504, 'within-lease'],
      [503, 'within-lease'],
      [503, 'off'],
    ] as const) {
      it(`${command}: a timeout change while a ${first} attempt is in flight drops the retry (${policy})`, async () => {
        let job: any;
        const server = makeServer(command, [first, 204], {
          // The handler shortens the timeout while the first attempt is outstanding.
          beforeFirstReply: async () => {
            await job.modifyJobTimeout({ newTimeoutMs: 1 });
          },
        });
        await runWorker(restClient(server, policy), async (j) => {
          job = j;
          return send(j, command).catch(() => {});
        });
        expect(server.updates).toBe(1);
        expect(server.sent).toBe(1);
      });
    }
  }

  it('complete: still retried after a timeout change (at-least-once completion)', async () => {
    let job: any;
    const server = makeServer('complete', [504, 204], {
      beforeFirstReply: async () => {
        await job.modifyJobTimeout({ newTimeoutMs: 1 });
      },
    });
    await runWorker(restClient(server), async (j) => {
      job = j;
      return j.complete();
    });
    expect(server.sent).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------
// Activation ordering (Effect worker: it tracks activation generations per job key).
// ---------------------------------------------------------------------------------------

const DEADLINE = 1_900_000_000_000;

/**
 * Run the Effect worker over the given activation batches (one batch per poll). The handler
 * for the n-th activation (1-based, in receipt order) sleeps `delays[n-1]` seconds before
 * completing. Returns the completeJob call options keyed by activation number.
 */
async function effectRun(batches: string[][], delays: number[]) {
  const opts = new Map<number, any>();
  // Stands in for the client's job-lease registry (jobs registered at receipt).
  const reg = new JobLeaseRegistry({ now: () => 0 });
  let polls = 0;
  let runs = 0;
  const job = (jobKey: string): Job =>
    ({
      jobKey,
      type: 'test-job',
      retries: 3,
      deadline: DEADLINE,
      jobLeaseToken: null,
      variables: {},
      customHeaders: {},
      processInstanceKey: '10',
    }) as unknown as Job;
  const methods: Record<string, unknown> = {
    activateJobs: () =>
      Effect.sync(() => {
        const batch = batches[polls++] ?? [];
        const jobs = batch.map(job);
        const attempt = reg.beginActivation('test-job');
        for (const j of jobs) reg.register(j, attempt);
        reg.endActivation(attempt, 'ok');
        return { jobs };
      }),
    // The fence is read at send time; the handle stays live afterwards.
    completeJob: (body: any, o: any) =>
      Effect.sync(
        () =>
          void opts.set(body.variables.run, {
            ...o,
            reg,
            staleAtSend: reg.isRetryFenced(o.jobCommandRetry[JOB_LEASE_HANDLE]),
          })
      ),
  };
  const client = new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient;
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop<{ run: number }>({
          type: 'test-job',
          concurrency: 8,
          handler: () =>
            Effect.suspend(() => {
              const run = ++runs;
              return Effect.as(Effect.sleep(`${delays[run - 1] ?? 0} seconds`), { run });
            }),
        })
      );
      yield* TestClock.adjust('30 seconds');
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(Layer.succeed(CamundaEffect, client)), Effect.provide(TestClock.layer()))
  );
  return opts;
}

const fresh = (o: any) => {
  expect(o?.jobCommandRetry?.[JOB_LEASE_HANDLE]?.deadlineMs).toBe(DEADLINE);
  expect(o.staleAtSend).toBe(false);
};
const stale = (o: any) => {
  expect(o?.jobCommandRetry?.[JOB_LEASE_HANDLE]).toBeDefined();
  expect(o.staleAtSend).toBe(true);
};

describe('lease tracking: activation ordering (Effect worker)', () => {
  it('the newer activation settles first: the older one, settling later, is superseded', async () => {
    const o = await effectRun([['1'], ['1']], [10, 0]);
    fresh(o.get(2));
    stale(o.get(1));
  });

  it('the older activation settles before the newer arrives: fresh at send, stale afterwards', async () => {
    // Run 1 completes at t=0 (before poll 2); its live probe flips when run 2 arrives.
    const o = await effectRun([['1'], ['1']], [0, 0]);
    fresh(o.get(1));
    expect(o.get(1).reg.isRetryFenced(o.get(1).jobCommandRetry[JOB_LEASE_HANDLE])).toBe(true);
    fresh(o.get(2));
  });

  it('three activations settling in reverse order: only the latest keeps its deadline', async () => {
    const o = await effectRun([['1'], ['1'], ['1']], [20, 10, 0]);
    fresh(o.get(3));
    stale(o.get(2));
    stale(o.get(1));
  });

  it('activations of other job keys never supersede each other', async () => {
    // Receipt order A, B, A: only the first A is superseded; B is unaffected.
    const o = await effectRun([['A', 'B'], ['A']], [10, 10, 0]);
    stale(o.get(1));
    fresh(o.get(2));
    fresh(o.get(3));
  });
});

// ---------------------------------------------------------------------------------------
// Each transport: a REST- and a Falcon-delivered activation are tracked alike.
// ---------------------------------------------------------------------------------------

describe('lease tracking: each transport (Promise worker)', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    FakeWebSocket.reset();
    vi.unstubAllGlobals();
  });

  const topology = {
    brokers: [],
    nano: { engine: 'nanobpmn', version: '0.23.0', falconPath: '/falcon', capabilities: [] },
  };

  for (const transport of ['rest', 'falcon'] as const) {
    it(`${transport}: a timeout change makes the activation's deadline stale for its commands`, async () => {
      const seen: Array<{ before: any; after: any; handle: any; fencedBefore: any }> = [];
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/v2/topology')) {
          return new Response(JSON.stringify(topology), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (/\/jobs\/activation\b/.test(url)) {
          const jobs = transport === 'rest' && seen.length === 0 ? [baseJob()] : [];
          await new Promise((r) => setTimeout(r, 5));
          return new Response(JSON.stringify({ jobs }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      const c = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_WORKER_TRANSPORT: transport,
        } as any,
        env: {},
        fetch: fetchImpl,
        log: { level: 'silent' },
      } as any);
      const w = c.createJobWorker({
        jobType: 'test-task',
        maxParallelJobs: 1,
        pollIntervalMs: 5,
        jobHandler: async (j: any) => {
          const before = jobCommandCallOptions(j).jobCommandRetry as any;
          const handle = leaseHandleOf(j);
          const fencedBefore = handle?.registry.isRetryFenced(handle);
          await j.modifyJobTimeout({ newTimeoutMs: 1 });
          const after = jobCommandCallOptions(j).jobCommandRetry as any;
          seen.push({ before, after, handle, fencedBefore });
          return j.ignore();
        },
      } as any);
      if (transport === 'falcon') {
        const ws = await FakeWebSocket.next();
        ws.serverSend({ type: 'welcome' });
        await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
        expect(w.transport).toBe('falcon');
        ws.serverSend({ type: 'job', job: baseJob() });
      }
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const [{ before, after, handle }] = seen;
      // Registered at receipt on the client's registry; both option sets carry the handle.
      expect(handle).toBeDefined();
      expect(typeof handle.deadlineMs).toBe('number');
      expect(before[JOB_LEASE_HANDLE]).toBe(handle);
      expect(after[JOB_LEASE_HANDLE]).toBe(handle);
      // The timeout change closed the activation for unfenced retries, live.
      expect(handle.registry.isRetryFenced(handle)).toBe(true);
      c.stopAllWorkers();
    });
  }
});

// ---------------------------------------------------------------------------------------
// Worker reconfiguration: configure() between activation and command.
// ---------------------------------------------------------------------------------------

describe('lease tracking: across client reconfiguration (REST worker)', () => {
  for (const command of ['fail', 'error'] as Command[]) {
    it(`${command}: the activation keeps its deadline across configure(): an unknown outcome is still retried`, async () => {
      const server = makeServer(command, [504, 204]);
      const c = restClient(server);
      await runWorker(c, async (j) => {
        c.configure({ log: { level: 'silent' } } as any);
        return send(j, command);
      });
      expect(server.sent).toBe(2);
    });

    it(`${command}: a timeout change before configure() still stops the retry after it`, async () => {
      const server = makeServer(command, [504, 204]);
      const c = restClient(server);
      await runWorker(c, async (j) => {
        await j.modifyJobTimeout({ newTimeoutMs: 1 });
        c.configure({ log: { level: 'silent' } } as any);
        return send(j, command).catch(() => {});
      });
      expect(server.sent).toBe(1);
    });

    it(`${command}: a timeout change after configure() stops the retry`, async () => {
      const server = makeServer(command, [504, 204]);
      const c = restClient(server);
      await runWorker(c, async (j) => {
        c.configure({ log: { level: 'silent' } } as any);
        await j.modifyJobTimeout({ newTimeoutMs: 1 });
        return send(j, command).catch(() => {});
      });
      expect(server.sent).toBe(1);
    });
  }
});
