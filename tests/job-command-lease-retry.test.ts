import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import type { Clock } from '../src/runtime/clock';

/**
 * Issue #744 — job-command retry depends on whether the command is fenced by a job lease
 * token, with one explicit switch (`unfencedFailAndError`) for unfenced failJob/throwError.
 *
 * | Command       | Lease token present         | No lease token                        |
 * |---------------|-----------------------------|---------------------------------------|
 * | completeJob   | retry not-applied + unknown | retry not-applied + unknown           |
 * | failJob       | retry not-applied + unknown | not-applied only; unknown per switch  |
 * | throwJobError | retry not-applied + unknown | same as failJob                       |
 */

type Command = 'complete' | 'fail' | 'error';
const PATHS: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
};
const JOB_KEY = '2251799813685249';
const TOKEN = 'lease-token-1';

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

interface Server {
  fetch: typeof fetch;
  /** Bodies of each command request, in order. */
  sent: any[];
  /** Clock time at each command request. */
  sentAt: number[];
  failJob: number;
}

/** A server that replies to `command` with `statuses` (the last one repeats). */
function makeServer(
  command: Command,
  statuses: number[],
  job: Record<string, unknown> = baseJob(),
  now: () => number = () => Date.now()
): Server {
  const server: Server = { fetch: undefined as any, sent: [], sentAt: [], failJob: 0 };
  let activated = false;
  const reply = (status: number, body?: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body ?? { title: 'X', status }), {
      status,
      headers: { 'Content-Type': 'application/problem+json' },
    });
  server.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const bodyText = req
      ? await req.clone().text()
      : typeof init?.body === 'string'
        ? init.body
        : '';
    if (/\/jobs\/activation\b/.test(url)) {
      const jobs = activated ? [] : [job];
      activated = true;
      return reply(200, { jobs });
    }
    if (PATHS[command].test(url)) {
      server.sent.push(bodyText ? JSON.parse(bodyText) : {});
      server.sentAt.push(now());
      const status = statuses[Math.min(server.sent.length - 1, statuses.length - 1)];
      return reply(status);
    }
    if (PATHS.fail.test(url)) {
      server.failJob++;
      return reply(204);
    }
    return reply(204);
  }) as typeof fetch;
  return server;
}

const RETRY_CONFIG = {
  CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
  CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
  CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
};

function client(server: Server, extra: Record<string, unknown> = {}) {
  const logs: any[] = [];
  const c = createCamundaClient({
    config: RETRY_CONFIG as any,
    env: {},
    fetch: server.fetch,
    log: { level: 'debug', transport: (e: any) => logs.push(e) },
    ...extra,
  } as any);
  return { client: c, logs };
}

const send = (c: any, command: Command, body: Record<string, unknown> = {}, opts?: any) =>
  command === 'complete'
    ? c.completeJob({ jobKey: JOB_KEY, ...body }, opts)
    : command === 'fail'
      ? c.failJob({ jobKey: JOB_KEY, errorMessage: 'x', ...body }, opts)
      : c.throwJobError({ jobKey: JOB_KEY, errorCode: 'E', ...body }, opts);

/** Run a worker whose handler issues `command` for its job; resolves once drained. */
async function runWorker(
  server: Server,
  command: Command,
  opts: {
    workerCfg?: Record<string, unknown>;
    clientExtra?: Record<string, unknown>;
    handler?: (j: any) => Promise<any>;
  } = {}
) {
  const { client: c, logs } = client(server, opts.clientExtra);
  let settled = false;
  const handler =
    opts.handler ??
    (async (j: any) =>
      command === 'complete'
        ? j.complete()
        : command === 'fail'
          ? j.fail({ errorMessage: 'x' })
          : j.error({ errorCode: 'E' }));
  const worker = c.createJobWorker({
    jobType: 'test-task',
    maxParallelJobs: 1,
    pollIntervalMs: 5,
    ...(opts.workerCfg ?? {}),
    jobHandler: async (j: any) => {
      try {
        return await handler(j);
      } finally {
        settled = true;
      }
    },
  } as any);
  const until = Date.now() + 5000;
  while (!settled && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
  expect(settled).toBe(true);
  const { timedOut } = await worker.stopGracefully({ waitUpToMs: 5000 });
  expect(timedOut).toBe(false);
  return logs;
}

const ALL: Command[] = ['complete', 'fail', 'error'];

describe('job-command retry: lease-token fencing (#744)', () => {
  it('a leased worker job sends jobLeaseToken on complete, fail and throwError', async () => {
    for (const command of ALL) {
      const server = makeServer(command, [204], baseJob({ jobLeaseToken: TOKEN }));
      await runWorker(server, command, { workerCfg: { withLease: true } });
      expect(server.sent).toHaveLength(1);
      expect(server.sent[0].jobLeaseToken).toBe(TOKEN);
    }
  });

  for (const leased of [false, true]) {
    it(`complete with an unknown outcome is retried (${leased ? 'with' : 'without'} a token)`, async () => {
      const server = makeServer('complete', [504, 204]);
      const { client: c } = client(server);
      await send(c, 'complete', leased ? { jobLeaseToken: TOKEN } : {});
      expect(server.sent).toHaveLength(2);
    });
  }

  for (const command of ALL) {
    it(`${command}: a 404 on a retry counts as done (debug log, no error, no failJob)`, async () => {
      const server = makeServer(command, [503, 404]);
      const logs = await runWorker(server, command);
      expect(server.sent).toHaveLength(2);
      if (command !== 'fail') expect(server.failJob).toBe(0);
      expect(
        logs.some(
          (l) =>
            l.level === 'debug' && String(l.args?.[0] ?? '').includes('job.command.retry.notFound')
        )
      ).toBe(true);
      expect(logs.some((l) => l.level === 'warn' || l.level === 'error')).toBe(false);
    });

    it(`${command}: a 409 on a retry of a leased command counts as done (info log)`, async () => {
      const server = makeServer(command, [504, 409]);
      const { client: c, logs } = client(server);
      await expect(send(c, command, { jobLeaseToken: TOKEN })).resolves.toBeUndefined();
      expect(server.sent).toHaveLength(2);
      expect(
        logs.some(
          (l) =>
            l.level === 'info' && String(l.args?.[0] ?? '').includes('job.command.retry.superseded')
        )
      ).toBe(true);
    });

    it(`${command}: with a lease token, an unknown outcome is retried`, async () => {
      const server = makeServer(command, [504, 204]);
      const { client: c } = client(server);
      await send(c, command, { jobLeaseToken: TOKEN });
      expect(server.sent).toHaveLength(2);
      expect(server.sent.every((b) => b.jobLeaseToken === TOKEN)).toBe(true);
    });
  }

  for (const command of ['fail', 'error'] as Command[]) {
    it(`${command}: without a token, an unknown outcome is not retried when off (default)`, async () => {
      const server = makeServer(command, [504, 204]);
      const { client: c } = client(server);
      const err: any = await send(c, command).catch((e: any) => e);
      expect(err.status).toBe(504);
      expect(err.outcomeUnknown).toBe(true);
      expect(server.sent).toHaveLength(1);
    });

    it(`${command}: without a token, not-applied (503) is still retried`, async () => {
      const server = makeServer(command, [503, 204]);
      const { client: c } = client(server);
      await send(c, command);
      expect(server.sent).toHaveLength(2);
    });

    it(`${command}: within-lease retries an unknown outcome and stops at deadline - margin`, async () => {
      let t = 0;
      const clock: Clock = {
        now: () => t,
        sleep: async (ms: number) => {
          await Promise.resolve();
          // Advance on zero-delay sleeps too, so a missing cutoff cannot hide behind
          // retry exhaustion at a frozen clock.
          t += Math.max(ms, 1);
        },
        deadline: (ms: number) => {
          const ac = new AbortController();
          const h = setTimeout(() => ac.abort(), ms);
          return { signal: ac.signal, dispose: () => clearTimeout(h) };
        },
      };
      const server = makeServer(command, [504], baseJob({ deadline: 10_000 }), () => t);
      const c = createCamundaClient({
        config: {
          ...RETRY_CONFIG,
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1000,
          CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1000,
          CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 1000,
        } as any,
        env: {},
        fetch: server.fetch,
        clock,
        random: { next: () => 0.999 },
        jobCommandRetry: { unfencedFailAndError: 'within-lease', leaseMarginMs: 2000 },
        log: { level: 'silent' },
      } as any);
      // Unknown-outcome retries need the activation-bound handle the client registered at
      // receipt (docs/design/job-lease-tracking.md 3.4): use the activated job object.
      const { jobs } = await (c as any).activateJobs({
        type: 'test-task',
        maxJobsToActivate: 1,
        timeout: 10_000,
        worker: 'w',
      });
      const job = jobs[0];
      const err: any = await (command === 'fail'
        ? job.fail({ errorMessage: 'x' })
        : job.error({ errorCode: 'E' })
      ).catch((e: any) => e);
      expect(err.status).toBe(504);
      expect(err.outcomeUnknown).toBe(true);
      expect(server.sent.length).toBeGreaterThan(1);
      // Every attempt started before deadline - margin; the last one close to it.
      expect(Math.max(...server.sentAt)).toBeLessThan(8000);
      expect(Math.max(...server.sentAt)).toBeGreaterThanOrEqual(7000);
      // Stopped by the lease cutoff, not by exhausting the attempt limit.
      expect(server.sent.length).toBeLessThan(1000);
    });

    it(`${command}: within-lease without a known deadline does not retry an unknown outcome`, async () => {
      const server = makeServer(command, [504, 204]);
      const { client: c } = client(server, {
        jobCommandRetry: { unfencedFailAndError: 'within-lease' },
      });
      await send(c, command).catch(() => {});
      expect(server.sent).toHaveLength(1);
    });
  }

  describe('a retry never reaches a newer activation (lease expires during backoff)', () => {
    const fakeClock = (onSleep?: () => void) => {
      const state = { t: 0 };
      const clock: Clock = {
        now: () => state.t,
        sleep: async (ms: number) => {
          await Promise.resolve();
          state.t += ms;
          onSleep?.();
        },
        deadline: (ms: number) => {
          const ac = new AbortController();
          const h = setTimeout(() => ac.abort(), ms);
          return { signal: ac.signal, dispose: () => clearTimeout(h) };
        },
      };
      return { clock, state };
    };
    const fakeClient = (server: Server, clock: Clock) =>
      createCamundaClient({
        config: {
          ...RETRY_CONFIG,
          CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 5000,
          CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 5000,
        } as any,
        env: {},
        fetch: server.fetch,
        clock,
        random: { next: () => 0.999 },
        jobCommandRetry: { unfencedFailAndError: 'within-lease', leaseMarginMs: 2000 },
        log: { level: 'silent' },
      } as any);

    for (const first of [503, 504]) {
      it(`complete without a token: a ${first} retry still runs after the lease expired`, async () => {
        const { clock, state } = fakeClock();
        const server = makeServer('complete', [first, 204], baseJob(), () => state.t);
        const c = fakeClient(server, clock);
        await expect(
          send(c, 'complete', {}, { jobCommandRetry: { deadline: 3000 } })
        ).resolves.toBeUndefined();
        expect(server.sent).toHaveLength(2);
      });
    }

    for (const command of ALL) {
      for (const first of command === 'complete' ? [] : [503]) {
        it(`${command} without a token: a ${first} retry is dropped once the lease expired`, async () => {
          const { clock, state } = fakeClock();
          // 503 then 204: the newer activation would accept the retried command.
          const server = makeServer(command, [first, 204], baseJob(), () => state.t);
          const c = fakeClient(server, clock);
          const err: any = await send(
            c,
            command,
            {},
            { jobCommandRetry: { deadline: 3000 } }
          ).catch((e: any) => e);
          expect(err?.status).toBe(first);
          expect(server.sent).toHaveLength(1);
        });
      }

      it(`${command} with a token: retries keep this activation's token; a newer one answers 409`, async () => {
        const body: Record<string, unknown> = { jobLeaseToken: TOKEN };
        const { clock, state } = fakeClock(() => {
          body.jobLeaseToken = 'lease-token-2';
        });
        // The lease expires during the backoff and the job is re-activated (new token).
        const server = makeServer(command, [503, 409], baseJob(), () => state.t);
        const c = fakeClient(server, clock);
        await expect(
          send(c, command, body, { jobCommandRetry: { deadline: 3000 } })
        ).resolves.toBeUndefined();
        expect(server.sent).toHaveLength(2);
        expect(server.sent.every((b) => b.jobLeaseToken === TOKEN)).toBe(true);
      });
    }
  });

  for (const command of ALL) {
    it(`${command}: retries exhausted give no failJob and exactly one warn log`, async () => {
      const server = makeServer(command, [503]);
      const logs = await runWorker(server, command);
      expect(server.sent).toHaveLength(4);
      if (command !== 'fail') expect(server.failJob).toBe(0);
      const warns = logs.filter((l) => l.level === 'warn');
      expect(warns).toHaveLength(1);
      expect(String(warns[0].args[0])).toContain(
        `job ${JOB_KEY}: ${command === 'complete' ? 'completeJob' : command === 'fail' ? 'failJob' : 'throwJobError'} outcome unknown after 4 attempts; the job will time out and be re-activated`
      );
    });
  }

  it('a handler error still gives failJob', async () => {
    const server = makeServer('fail', [204]);
    await runWorker(server, 'fail', {
      handler: async () => {
        throw new Error('handler boom');
      },
    });
    expect(server.sent).toHaveLength(1);
    expect(server.sent[0].errorMessage).toBe('handler boom');
  });
});

describe('job-command retry switch: precedence (#744)', () => {
  // Worker job deadline far in the future, so within-lease always permits a retry.
  const unfencedFailSends = async (opts: {
    env?: Record<string, string>;
    clientExtra?: Record<string, unknown>;
    workerCfg?: Record<string, unknown>;
  }) => {
    const server = makeServer('fail', [504, 204]);
    const { client: c } = client(server, { env: opts.env ?? {}, ...(opts.clientExtra ?? {}) });
    let settled = false;
    const worker = c.createJobWorker({
      jobType: 'test-task',
      maxParallelJobs: 1,
      pollIntervalMs: 5,
      ...(opts.workerCfg ?? {}),
      jobHandler: async (j: any) => {
        try {
          return await j.fail({ errorMessage: 'x' });
        } catch {
          return 'JOB_ACTION_RECEIPT';
        } finally {
          settled = true;
        }
      },
    } as any);
    const until = Date.now() + 5000;
    while (!settled && Date.now() < until) await new Promise((r) => setTimeout(r, 5));
    await worker.stopGracefully({ waitUpToMs: 5000 });
    return server.sent.length;
  };

  it('default is off', async () => {
    expect(await unfencedFailSends({})).toBe(1);
    const { client: c } = client(makeServer('fail', [204]));
    expect(c.getConfig().jobCommandRetry).toEqual({
      unfencedFailAndError: 'off',
      leaseMarginMs: 2000,
    });
  });

  it('environment enables within-lease', async () => {
    const env = {
      CAMUNDA_JOB_COMMAND_RETRY_UNFENCED: 'within-lease',
      CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS: '500',
    };
    expect(await unfencedFailSends({ env })).toBe(2);
    const { client: c } = client(makeServer('fail', [204]), { env });
    expect(c.getConfig().jobCommandRetry).toEqual({
      unfencedFailAndError: 'within-lease',
      leaseMarginMs: 500,
    });
  });

  it('explicit client config wins over the environment', async () => {
    const env = { CAMUNDA_JOB_COMMAND_RETRY_UNFENCED: 'within-lease' };
    expect(
      await unfencedFailSends({
        env,
        clientExtra: { jobCommandRetry: { unfencedFailAndError: 'off' } },
      })
    ).toBe(1);
    // Flat env-style config overrides also beat the environment.
    expect(
      await unfencedFailSends({
        env,
        clientExtra: { config: { ...RETRY_CONFIG, CAMUNDA_JOB_COMMAND_RETRY_UNFENCED: 'off' } },
      })
    ).toBe(1);
    // The structured option beats the flat override.
    const { client: c } = client(makeServer('fail', [204]), {
      config: { ...RETRY_CONFIG, CAMUNDA_JOB_COMMAND_RETRY_UNFENCED: 'off' },
      jobCommandRetry: { unfencedFailAndError: 'within-lease', leaseMarginMs: 10 },
    });
    expect(c.getConfig().jobCommandRetry).toEqual({
      unfencedFailAndError: 'within-lease',
      leaseMarginMs: 10,
    });
  });

  it('per-worker option wins over client config', async () => {
    expect(
      await unfencedFailSends({
        clientExtra: { jobCommandRetry: { unfencedFailAndError: 'off' } },
        workerCfg: { jobCommandRetry: { unfencedFailAndError: 'within-lease' } },
      })
    ).toBe(2);
    expect(
      await unfencedFailSends({
        clientExtra: { jobCommandRetry: { unfencedFailAndError: 'within-lease' } },
        workerCfg: { jobCommandRetry: { unfencedFailAndError: 'off' } },
      })
    ).toBe(1);
  });

  it('configure() applies the structured option', () => {
    const { client: c } = client(makeServer('fail', [204]));
    c.configure({ jobCommandRetry: { unfencedFailAndError: 'within-lease' } } as any);
    expect(c.getConfig().jobCommandRetry.unfencedFailAndError).toBe('within-lease');
  });
});

vi.setConfig({ testTimeout: 20_000 });
