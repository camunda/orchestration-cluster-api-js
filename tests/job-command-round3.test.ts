import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { installClientCallHandler } from '../src/runtime/clientProxy';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';
import { executeJobCommandWithRetry, type JobCommandLease } from '../src/runtime/retry';
import { installSendTracking, trackSend } from '../src/runtime/sendTracking';

/**
 * Issue #744 — lease-cutoff and handler-failure guards for job commands:
 * - an invalid lease margin (negative or non-finite) disables within-lease retries;
 * - a job whose timeout was changed no longer passes its stale activation deadline;
 * - every job-command error for the current job (also terminal ones: 400, first-attempt 409)
 *   suppresses the handler-failure failJob;
 * - the lease cutoff is re-checked right before a retry reaches the transport;
 * - a threaded handler's awaited job commands get the worker's retry context.
 */

const JOB_KEY = '2251799813685249';
type Command = 'complete' | 'fail' | 'error';
const ALL: Command[] = ['complete', 'fail', 'error'];
const OP: Record<Command, string> = {
  complete: 'completeJob',
  fail: 'failJob',
  error: 'throwJobError',
};
const PATHS: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
};

const baseJob = (overrides: Record<string, unknown> = {}) => ({
  jobKey: JOB_KEY,
  type: 'test-task',
  processInstanceKey: '2251799813685250',
  processDefinitionKey: '2251799813685251',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'task-1',
  elementInstanceKey: '2251799813685252',
  retries: 3,
  deadline: Date.now() + 3_600_000,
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
  ...overrides,
});

const reply = (status: number) =>
  new Response(status === 204 ? null : JSON.stringify({ title: 'X', status }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });

function makeServer(command: Command, statuses: number[]) {
  const s = { sent: 0, failJob: 0, fetch: undefined as unknown as typeof fetch };
  let activated = false;
  s.fetch = (async (input: RequestInfo | URL) => {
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
      s.sent++;
      return reply(statuses[Math.min(s.sent - 1, statuses.length - 1)]);
    }
    if (PATHS.fail.test(url)) {
      s.failJob++;
      return reply(204);
    }
    return reply(204);
  }) as typeof fetch;
  return s;
}

const CONFIG = {
  CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
  CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
  CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
};

function newClient(server: { fetch: typeof fetch }, extra: Record<string, unknown> = {}) {
  const logs: any[] = [];
  const client = createCamundaClient({
    config: CONFIG as any,
    env: {},
    fetch: server.fetch,
    log: { level: 'debug', transport: (e: any) => logs.push(e) },
    ...extra,
  } as any);
  return { client, logs };
}

async function runWorker(
  client: any,
  handler: (j: any) => Promise<any>,
  workerCfg: Record<string, unknown> = {}
) {
  let settled = false;
  const worker = client.createJobWorker({
    jobType: 'test-task',
    maxParallelJobs: 1,
    pollIntervalMs: 5,
    ...workerCfg,
    jobHandler: async (j: any) => {
      try {
        return await handler(j);
      } finally {
        settled = true;
      }
    },
  });
  const until = Date.now() + 5000;
  while (!settled && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  expect(settled).toBe(true);
  const { timedOut } = await worker.stopGracefully({ waitUpToMs: 5000 });
  expect(timedOut).toBe(false);
}

const issue = (j: any, command: Command) =>
  command === 'complete'
    ? j.complete()
    : command === 'fail'
      ? j.fail({ errorMessage: 'x' })
      : j.error({ errorCode: 'E' });

describe('job-command lease cutoff and handler-failure guards (#744)', () => {
  for (const command of ['fail', 'error'] as Command[]) {
    for (const margin of [-2000, Number.NaN, Number.NEGATIVE_INFINITY]) {
      it(`${command}: leaseMarginMs ${margin} disables within-lease retries`, async () => {
        const server = makeServer(command, [504, 204]);
        const { client } = newClient(server, {
          jobCommandRetry: { unfencedFailAndError: 'within-lease' },
        });
        const send = command === 'fail' ? client.failJob : client.throwJobError;
        const err: any = await send
          .call(client, { jobKey: JOB_KEY, errorMessage: 'x', errorCode: 'E' } as any, {
            jobCommandRetry: { deadline: Date.now() + 3_600_000, leaseMarginMs: margin },
          })
          .catch((e: any) => e);
        expect(err.outcomeUnknown).toBe(true);
        expect(server.sent).toBe(1);
      });
    }

    it(`${command}: after modifyJobTimeout, an unknown outcome is not retried within-lease`, async () => {
      const server = makeServer(command, [504, 204]);
      const { client } = newClient(server);
      await runWorker(
        client,
        async (j) => {
          await j.modifyJobTimeout({ newTimeoutMs: 1000 });
          return issue(j, command);
        },
        { jobCommandRetry: { unfencedFailAndError: 'within-lease' } }
      );
      expect(server.sent).toBe(1);
    });
  }

  /** An activation registered on a fresh registry, with its command-side lease view. */
  function leasedActivation(deadline: number): { reg: JobLeaseRegistry; lease: JobCommandLease } {
    const reg = new JobLeaseRegistry({ now: () => 0 });
    const attempt = reg.beginActivation('t');
    const h = reg.register({ jobKey: '1', type: 't', deadline }, attempt)!;
    reg.endActivation(attempt, 'ok');
    return {
      reg,
      lease: {
        tracked: true,
        deadline: h.deadlineMs,
        fenced: () => reg.isRetryFenced(h),
        mayRetryUnfenced: (now, margin) => reg.mayRetryUnfenced(h, now, margin),
      },
    };
  }

  for (const opId of ['failJob', 'throwJobError']) {
    for (const status of [504, 503, 429]) {
      it(`${opId}: a timeout change during backoff after ${status} stops the unfenced retry`, async () => {
        const { reg, lease } = leasedActivation(3_600_000);
        let attempts = 0;
        const op = async () => {
          attempts++;
          throw Object.assign(new Error('gw'), { status });
        };
        const err: any = await executeJobCommandWithRetry(
          op,
          {
            opId,
            body: { jobKey: '1' },
            settings: { unfencedFailAndError: 'within-lease', leaseMarginMs: 2000 },
            lease,
          },
          { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 },
          {
            clock: {
              now: () => 0,
              // updateJob (timeout change) lands while the command backs off.
              sleep: async () => {
                reg.beginUpdate('1');
              },
            } as any,
            random: { next: () => 0 },
          }
        ).catch((e: any) => e);
        expect(attempts).toBe(1);
        expect(err.status).toBe(status);
        if (status === 504) expect(err.outcomeUnknown).toBe(true);
      });

      it(`${opId}: a timeout changed before the command starts stops the unfenced retry after ${status}`, async () => {
        const { reg, lease } = leasedActivation(3_600_000);
        reg.endUpdate(reg.beginUpdate('1'), 'ok');
        let attempts = 0;
        const op = async () => {
          attempts++;
          throw Object.assign(new Error('gw'), { status });
        };
        const err: any = await executeJobCommandWithRetry(
          op,
          {
            opId,
            body: { jobKey: '1' },
            settings: { unfencedFailAndError: 'within-lease', leaseMarginMs: 2000 },
            lease,
          },
          { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 },
          {
            clock: { now: () => 0, sleep: async () => {} } as any,
            random: { next: () => 0 },
          }
        ).catch((e: any) => e);
        expect(attempts).toBe(1);
        expect(err.status).toBe(status);
      });
    }
  }

  for (const command of ALL) {
    for (const status of [400, 409]) {
      it(`${command}: a terminal ${status} from the job's own command gives no failJob`, async () => {
        const server = makeServer(command, [status]);
        const { client, logs } = newClient(server);
        await runWorker(client, (j) => issue(j, command));
        expect(server.sent).toBe(1);
        if (command !== 'fail') expect(server.failJob).toBe(0);
        const warns = logs.filter((l) => l.level === 'warn');
        expect(warns).toHaveLength(1);
        expect(String(warns[0].args[0])).toContain(`job.command.failed: job ${JOB_KEY}`);
      });
    }

    it(`${OP[command]}: an error for another job keeps the handler-failure path`, () => {
      const e = Object.assign(new Error('bad'), {
        operationId: OP[command],
        status: 400,
        jobKey: '1',
      });
      expect(classifyJobCommandFailure(e, JOB_KEY)).toBeUndefined();
      expect(classifyJobCommandFailure(e, '1')).toBe('rejected');
    });
  }

  for (const opId of ['failJob', 'throwJobError']) {
    it(`${opId}: the lease cutoff is re-checked right before the retry reaches the transport`, async () => {
      let t = 0;
      let reqInterceptor!: (r: Request, o: any) => Request;
      installSendTracking({
        interceptors: {
          request: { use: (fn: any) => (reqInterceptor = fn) },
          error: { use: () => {} },
        },
      });
      let transportCalls = 0;
      const tracked = trackSend(async () => {
        transportCalls++;
        return reply(504);
      });
      const ac = new AbortController();
      let attempts = 0;
      const op = async () => {
        attempts++;
        // A slow request interceptor (e.g. token fetch) on the retry crosses the cutoff.
        if (attempts === 2) t = 9_000;
        const req = reqInterceptor(new Request('http://localhost/v2/jobs/1/failure'), {
          signal: ac.signal,
        });
        const res = await tracked(req);
        throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      };
      const err: any = await executeJobCommandWithRetry(
        op,
        {
          opId,
          body: { jobKey: '1' },
          signal: ac.signal,
          settings: { unfencedFailAndError: 'within-lease', leaseMarginMs: 2000 },
          deadline: 10_000,
        },
        { maxAttempts: 5, baseDelayMs: 1, maxDelayMs: 1 },
        {
          clock: { now: () => t, sleep: async () => {} } as any,
          random: { next: () => 0 },
        }
      ).catch((e: any) => e);
      expect(attempts).toBe(2);
      expect(transportCalls).toBe(1);
      expect(err.status).toBe(504);
      expect(err.outcomeUnknown).toBe(true);
      expect(err.attempts).toBe(1);
    });
  }
});

describe('threaded handler: awaited job commands get the worker retry context (#744)', () => {
  function call(port: any, method: string, args: unknown[]) {
    const callId = `c-${Math.random()}`;
    return new Promise<any>((resolve) => {
      const h = (m: any) => {
        if (m?.type === 'client-call-result' && m.callId === callId) {
          port.off('message', h);
          resolve(m);
        }
      };
      port.on('message', h);
      port.postMessage({ type: 'client-call', callId, method, args });
    });
  }

  for (const op of ['completeJob', 'failJob', 'throwJobError']) {
    it(`${op}: the job's own command gets the context; explicit options win`, async () => {
      const { port1, port2 } = new MessageChannel();
      const seen: any[] = [];
      installClientCallHandler(port1 as any, { [op]: async (...a: any[]) => seen.push(a) } as any, {
        jobKey: '7',
        callOptions: () => ({
          jobCommandRetry: { deadline: 1000, unfencedFailAndError: 'within-lease' },
        }),
      });
      await call(port2, op, [{ jobKey: '7' }]);
      await call(port2, op, [
        { jobKey: '7' },
        { jobCommandRetry: { unfencedFailAndError: 'off' } },
      ]);
      await call(port2, op, [{ jobKey: '8' }]);
      port1.close();
      expect(seen[0][1].jobCommandRetry).toEqual({
        deadline: 1000,
        unfencedFailAndError: 'within-lease',
      });
      expect(seen[1][1].jobCommandRetry).toEqual({ deadline: 1000, unfencedFailAndError: 'off' });
      expect(seen[2]).toHaveLength(1);
    });
  }

  it("a handler's updateJob changing the timeout invalidates the activation on the client", async () => {
    const { port1, port2 } = new MessageChannel();
    const client: any = createCamundaClient({
      config: CONFIG as any,
      env: {},
      fetch: (async () => new Response(null, { status: 204 })) as any,
      log: { level: 'silent' },
    } as any);
    const reg = client._leaseRegistry;
    const attempt = reg.beginActivation('t');
    const h = reg.register({ jobKey: '7', type: 't', deadline: Date.now() + 60_000 }, attempt);
    reg.endActivation(attempt, 'ok');
    installClientCallHandler(port1 as any, client, { jobKey: '7' });
    await call(port2, 'updateJob', [{ jobKey: '7', changeset: { retries: 1 } }]);
    await call(port2, 'updateJob', [{ jobKey: '8', changeset: { timeout: 1 } }]);
    expect(reg.isRetryFenced(h)).toBe(false);
    await call(port2, 'updateJob', [{ jobKey: '7', changeset: { timeout: 1 } }]);
    port1.close();
    expect(reg.isRetryFenced(h)).toBe(true);
  });
});
