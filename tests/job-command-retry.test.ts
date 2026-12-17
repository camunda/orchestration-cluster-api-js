import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';

/**
 * Issue #727 — job commands (completeJob / failJob / throwJobError) are not idempotent.
 *
 * 1. They are retried only when the command was demonstrably NOT applied: 429, 503, or a
 *    connection failure before the request was sent. Never on 504/502/500 or a transport
 *    error after sending.
 * 2. When the outcome is unknown, the worker does NOT send a follow-up failJob.
 * 3. A 404 on a job command is logged as a warning and does not trigger failJob.
 *
 * Asserted for every job command (the defect class), not only completion.
 */

type Command = 'complete' | 'fail' | 'error';
const PATHS: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
};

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

type Reply =
  | { status: number; unreadable?: boolean | 'abort' }
  | { syncThrow: () => unknown }
  | { throw: () => Error }
  | { hang: true };

/** Resolved by a `hang` reply once its abort listener is registered (the command is in flight). */
let markInFlight: () => void = () => {};
/** When set, clients use a custom authProvider (exercises the provider redaction fetch wrapper). */
let useAuthProvider = false;

function makeServer(command: Command, replies: Reply[], logEvents?: any[]) {
  const counts = { command: 0, failJob: 0 };
  let activated = false;
  const json = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/problem+json' },
    });
  const asyncFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/\/jobs\/activation\b/.test(url)) {
      const jobs = activated ? [] : [job];
      activated = true;
      return json(200, { jobs });
    }
    if (PATHS[command].test(url)) {
      const r = replies[Math.min(counts.command, replies.length - 1)];
      counts.command++;
      if ('throw' in r) throw r.throw();
      if ('syncThrow' in r) throw new Error('unreachable');
      if ('hang' in r) {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          );
          markInFlight();
        });
      }
      if (r.unreadable) {
        // Headers arrived, but reading the error body fails.
        const body = new ReadableStream({
          start(c) {
            // 'abort': the transport's own timeout fires while reading the body.
            c.error(
              r.unreadable === 'abort'
                ? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
                : new TypeError('terminated')
            );
          },
        });
        return new Response(body, { status: r.status });
      }
      return r.status === 204 ? json(204, null) : json(r.status, { title: 'X', status: r.status });
    }
    if (PATHS.fail.test(url)) {
      counts.failJob++;
      return json(204, null);
    }
    return json(204, null);
  };
  // Not async: a `syncThrow` reply throws synchronously from fetch itself, as an injected
  // fetch may, before any promise exists.
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (PATHS[command].test(url)) {
      const r = replies[Math.min(counts.command, replies.length - 1)];
      if ('syncThrow' in r) {
        counts.command++;
        throw r.syncThrow();
      }
    }
    return asyncFetch(input, init);
  });
  const client = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
    } as any,
    fetch: fetchMock as unknown as typeof fetch,
    ...(useAuthProvider
      ? { authProvider: { getAuthHeaders: async () => ({ 'X-Custom': 'byo-value' }) } }
      : {}),
    ...(logEvents ? { log: { level: 'debug', transport: (e: any) => logEvents.push(e) } } : {}),
  } as any);
  return { client, counts };
}

type Handler = (j: any, client: any) => Promise<any>;

/**
 * Issue #744: completeJob is retried after an unknown outcome (with or without a lease
 * token); unfenced failJob/throwJobError are not (default switch `off`). `max` is the
 * attempt count when every attempt fails (CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS = 4).
 */
const unknownSends = (command: Command, max = 4) => (command === 'complete' ? max : 1);

const defaultHandler =
  (command: Command): Handler =>
  async (j) => {
    if (command === 'complete') return await j.complete();
    if (command === 'fail') return await j.fail({ errorMessage: 'x' });
    return await j.error({ errorCode: 'E' });
  };

async function runWorker(command: Command, replies: Reply[], handler?: Handler, logEvents?: any[]) {
  const { client, counts } = makeServer(command, replies, logEvents);
  let settled = false;
  const run = handler ?? defaultHandler(command);
  const worker = client.createJobWorker({
    jobType: 'test-task',
    maxParallelJobs: 1,
    pollIntervalMs: 5,
    jobHandler: async (j) => {
      try {
        return await run(j, client);
      } finally {
        settled = true;
      }
    },
  });
  const deadline = Date.now() + 5000;
  while (!settled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  expect(settled).toBe(true);
  // Drain the worker: stopGracefully resolves once active handlers (including the
  // worker's catch/failJob follow-up) have finished, so the counts below are final.
  const { timedOut } = await worker.stopGracefully({ waitUpToMs: 5000 });
  expect(timedOut).toBe(false);
  return counts;
}

const connErr = (code: string) => () => {
  const e = new TypeError('fetch failed') as any;
  e.cause = Object.assign(new Error(code), { code });
  return e;
};

// Node's NodeAggregateError copies errors[0].code onto the aggregate itself; `ownCode`
// reproduces that shape so the every-member rule cannot be bypassed via the aggregate's code.
const aggErr =
  (codes: string[], ownCode = false) =>
  () => {
    const e = new TypeError('fetch failed') as any;
    const agg = new AggregateError(
      codes.map((code) => Object.assign(new Error(code), { code })),
      'multiple'
    ) as any;
    if (ownCode && codes.length > 0) {
      agg.code = codes[0];
      agg.syscall = 'connect';
    }
    e.cause = agg;
    return e;
  };

describe('job commands: retry only when not applied; no failJob after unknown outcome', () => {
  const commands: Command[] = ['complete', 'fail', 'error'];
  for (const command of commands) {
    for (const status of [504, 502, 500]) {
      it(`${command}: ${status} is sent once (complete: retried) and no failJob follows`, async () => {
        const counts = await runWorker(command, [{ status }]);
        expect(counts.command).toBe(unknownSends(command));
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }
    it(`${command}: connection reset after send: complete retried, fail/error not; no failJob follows`, async () => {
      const counts = await runWorker(command, [{ throw: connErr('ECONNRESET') }]);
      expect(counts.command).toBe(unknownSends(command));
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: 404 is not retried and no failJob follows`, async () => {
      const counts = await runWorker(command, [{ status: 404 }]);
      expect(counts.command).toBe(1);
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    for (const status of [503, 429]) {
      it(`${command}: ${status} is retried`, async () => {
        const counts = await runWorker(command, [{ status }, { status: 204 }]);
        expect(counts.command).toBe(2);
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }
    it(`${command}: post-handshake TLS error is not retried and no failJob follows`, async () => {
      const counts = await runWorker(command, [
        { throw: connErr('ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC') },
      ]);
      expect(counts.command).toBe(unknownSends(command));
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: request serialization failure sends no follow-up failJob`, async () => {
      const circular: any = {};
      circular.self = circular;
      const counts = await runWorker(command, [{ status: 204 }], async (j) => {
        if (command === 'complete') return await j.complete(circular);
        if (command === 'fail') return await j.fail({ errorMessage: 'x', variables: circular });
        return await j.error({ errorCode: 'E', variables: circular });
      });
      // The command never reached fetch, but a job-command error is never turned into a
      // failJob for that job (issue #744): the job times out and is re-activated.
      expect(counts.command).toBe(0);
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: cancelling an in-flight command sends no follow-up failJob`, async () => {
      const inFlight = new Promise<void>((resolve) => {
        markInFlight = resolve;
      });
      const counts = await runWorker(command, [{ hang: true }], async (j, client) => {
        const jobKey = j.jobKey;
        const p =
          command === 'complete'
            ? client.completeJob({ jobKey })
            : command === 'fail'
              ? client.failJob({ jobKey, errorMessage: 'x' })
              : client.throwJobError({ jobKey, errorCode: 'E' });
        await inFlight;
        p.cancel();
        const e: any = await p.catch((x: any) => x);
        expect(e?.name).toBe('CancelSdkError');
        expect(classifyJobCommandFailure(e)).toBe('unknown');
        throw e;
      });
      expect(counts.command).toBe(1);
      expect(counts.failJob).toBe(0);
    });
    it(`${command}: aborting mid-command sends no failJob, and a later 404 is not surfaced as a failure`, async () => {
      // Issue #739: an interruption while the command is in flight leaves its outcome
      // unknown (it may have been applied). No compensating failJob follows; a later
      // NOT_FOUND for the same job means "already applied", not an error.
      const inFlight = new Promise<void>((resolve) => {
        markInFlight = resolve;
      });
      const events: any[] = [];
      const send = (client: any, jobKey: any) =>
        command === 'complete'
          ? client.completeJob({ jobKey })
          : command === 'fail'
            ? client.failJob({ jobKey, errorMessage: 'x' })
            : client.throwJobError({ jobKey, errorCode: 'E' });
      const counts = await runWorker(
        command,
        [{ hang: true }, { status: 404 }],
        async (j, client) => {
          const p = send(client, j.jobKey);
          await inFlight;
          p.cancel();
          const first: any = await p.catch((x: any) => x);
          expect(classifyJobCommandFailure(first)).toBe('unknown');
          // Re-issue the command (e.g. after re-activation): the job is gone.
          const second: any = await send(client, j.jobKey).catch((x: any) => x);
          expect(second?.status).toBe(404);
          expect(classifyJobCommandFailure(second)).toBe('not-found');
          throw second;
        },
        events
      );
      expect(counts.command).toBe(2);
      expect(counts.failJob).toBe(0);
      const tags = events.map((e) => String(e.args?.[0] ?? ''));
      expect(tags.some((t) => t.startsWith('job.command.notFound'))).toBe(true);
      expect(tags).not.toContain('job.handler.error');
      expect(tags).not.toContain('job.fail.error');
    });
    it(`${command}: cancelling before the request is sent is not outcome-unknown`, async () => {
      const { client } = makeServer(command, [{ status: 204 }]);
      const jobKey = job.jobKey as any;
      const p: any =
        command === 'complete'
          ? client.completeJob({ jobKey })
          : command === 'fail'
            ? client.failJob({ jobKey, errorMessage: 'x' })
            : client.throwJobError({ jobKey, errorCode: 'E' });
      // Cancel synchronously: request validation / backpressure are still pending.
      p.cancel();
      const e: any = await p.catch((x: any) => x);
      expect(e?.name).toBe('CancelSdkError');
      expect(e?.outcomeUnknown).toBeUndefined();
      expect(classifyJobCommandFailure(e)).not.toBe('unknown');
    });
    for (const status of [429, 503]) {
      it(`${command}: cancelling during retry backoff after ${status} is not outcome-unknown`, async () => {
        let first: () => void = () => {};
        const answered = new Promise<void>((r) => {
          first = r;
        });
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (PATHS[command].test(url)) {
            setTimeout(first, 0);
            return new Response(JSON.stringify({ title: 'X', status }), {
              status,
              headers: { 'Content-Type': 'application/problem+json' },
            });
          }
          return new Response(null, { status: 204 });
        });
        const client: any = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
            // Long backoff: the cancel lands while waiting, with nothing in flight.
            CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 5000,
            CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 5000,
          } as any,
          fetch: fetchMock as unknown as typeof fetch,
        });
        const jobKey = job.jobKey as any;
        const p: any =
          command === 'complete'
            ? client.completeJob({ jobKey })
            : command === 'fail'
              ? client.failJob({ jobKey, errorMessage: 'x' })
              : client.throwJobError({ jobKey, errorCode: 'E' });
        await answered;
        p.cancel();
        const e: any = await p.catch((x: any) => x);
        expect(e?.name).toBe('CancelSdkError');
        expect(e?.outcomeUnknown).toBeUndefined();
        // Not outcome-unknown, but still a job-command error: no follow-up failJob.
        expect(classifyJobCommandFailure(e)).toBe('rejected');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    }
    for (const status of [429, 503]) {
      it(`${command}: ${status} with an unreadable body is still retried`, async () => {
        const counts = await runWorker(command, [{ status, unreadable: true }, { status: 204 }]);
        expect(counts.command).toBe(2);
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }
    it(`${command}: 404 with an unreadable body is not-found, no failJob`, async () => {
      const counts = await runWorker(command, [{ status: 404, unreadable: true }], async (j) => {
        const e: any = await defaultHandler(command)(j, undefined).catch((x: any) => x);
        expect(e?.status).toBe(404);
        expect(classifyJobCommandFailure(e)).toBe('not-found');
        throw e;
      });
      expect(counts.command).toBe(1);
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: cancelling while auth headers are pending is not outcome-unknown`, async () => {
      let releaseToken: () => void = () => {};
      let sent = 0;
      let tokenRequested: () => void = () => {};
      const tokenAsked = new Promise<void>((r) => {
        tokenRequested = r;
      });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (/token/.test(url)) {
          tokenRequested();
          await new Promise<void>((r) => {
            releaseToken = r;
          });
          return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Real fetch rejects an already-aborted request without sending it.
        if (input instanceof Request && input.signal.aborted) {
          throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        }
        sent++;
        return new Response(null, { status: 204 });
      });
      const client: any = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'OAUTH',
          CAMUNDA_OAUTH_URL: 'http://localhost:18080/token',
          CAMUNDA_CLIENT_ID: 'id',
          CAMUNDA_CLIENT_SECRET: 'secret',
        } as any,
        fetch: fetchMock as unknown as typeof fetch,
      });
      const jobKey = job.jobKey as any;
      const p: any =
        command === 'complete'
          ? client.completeJob({ jobKey })
          : command === 'fail'
            ? client.failJob({ jobKey, errorMessage: 'x' })
            : client.throwJobError({ jobKey, errorCode: 'E' });
      await tokenAsked;
      p.cancel();
      const e: any = await p.catch((x: any) => x);
      releaseToken();
      expect(e?.name).toBe('CancelSdkError');
      expect(e?.outcomeUnknown).toBeUndefined();
      expect(classifyJobCommandFailure(e)).not.toBe('unknown');
      // Let the (now aborted) request finish its pipeline; it must not count as sent.
      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toBe(0);
    });
    it(`${command}: connection refused (not sent) is retried`, async () => {
      const counts = await runWorker(command, [
        { throw: connErr('ECONNREFUSED') },
        { status: 204 },
      ]);
      expect(counts.command).toBe(2);
    });
    it(`${command}: aggregate mixing pre-send and post-send errors is not retried`, async () => {
      const counts = await runWorker(command, [
        { throw: aggErr(['ECONNREFUSED', 'ECONNRESET']) },
        { status: 204 },
      ]);
      expect(counts.command).toBe(unknownSends(command, 2));
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: mixed aggregate carrying its own pre-send code (Node shape) is not retried`, async () => {
      const counts = await runWorker(command, [
        { throw: aggErr(['ECONNREFUSED', 'ECONNRESET'], true) },
        { status: 204 },
      ]);
      expect(counts.command).toBe(unknownSends(command, 2));
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: Node-shaped aggregate of only pre-send errors is retried`, async () => {
      const counts = await runWorker(command, [
        { throw: aggErr(['ECONNREFUSED', 'EHOSTUNREACH'], true) },
        { status: 204 },
      ]);
      expect(counts.command).toBe(2);
    });
    it(`${command}: empty aggregate is not retried`, async () => {
      const counts = await runWorker(command, [{ throw: aggErr([]) }, { status: 204 }]);
      expect(counts.command).toBe(unknownSends(command, 2));
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: aggregate of only pre-send errors is retried`, async () => {
      const counts = await runWorker(command, [
        { throw: aggErr(['ECONNREFUSED', 'EHOSTUNREACH']) },
        { status: 204 },
      ]);
      expect(counts.command).toBe(2);
    });
  }

  it('flags outcome-unknown for 504; 503 exhaustion is not unknown but exhausted (#744)', async () => {
    const { client } = makeServer('complete', [{ status: 504 }]);
    const e504: any = await client.completeJob({ jobKey: job.jobKey as any }).catch((e) => e);
    expect(e504.status).toBe(504);
    expect(classifyJobCommandFailure(e504)).toBe('unknown');

    const s2 = makeServer('complete', [{ status: 503 }]);
    const e503: any = await s2.client.completeJob({ jobKey: job.jobKey as any }).catch((e) => e);
    expect(e503.status).toBe(503);
    expect(s2.counts.command).toBe(4);
    expect(e503.outcomeUnknown).toBeUndefined();
    expect(e503.retriesExhausted).toBe(true);
    // Retries exhausted: no failJob follows (the engine is unreachable).
    expect(classifyJobCommandFailure(e503)).toBe('unknown');
  });
});

describe('job commands: review follow-ups (#737)', () => {
  for (const command of ['complete', 'fail', 'error'] as Command[]) {
    const send = (client: any, jobKey: any) =>
      command === 'complete'
        ? client.completeJob({ jobKey })
        : command === 'fail'
          ? client.failJob({ jobKey, errorMessage: 'x' })
          : client.throwJobError({ jobKey, errorCode: 'E' });

    for (const status of [404, 504]) {
      it(`${command}: a ${status} on a command for ANOTHER job keeps the normal failJob path`, async () => {
        let err: any;
        const counts = await runWorker(command, [{ status }], async (_j, client) => {
          err = await send(client, '9999').catch((x: any) => x);
          throw err;
        });
        expect(err?.jobKey).toBe('9999');
        expect(classifyJobCommandFailure(err, job.jobKey)).toBeUndefined();
        expect(classifyJobCommandFailure(err, '9999')).toBeDefined();
        // The worker reports job A's failure (for the 'fail' command the follow-up shares its path).
        if (command !== 'fail') expect(counts.failJob).toBe(1);
        else expect(counts.command).toBe(2);
      });
    }

    for (const value of ['boom', 42, undefined, null]) {
      it(`${command}: primitive transport rejection (${String(value)}) is outcome-unknown, no failJob`, async () => {
        let err: any;
        const counts = await runWorker(
          command,
          [
            {
              throw: () => {
                throw value;
              },
            } as any,
          ],
          async (j) => {
            try {
              return await defaultHandler(command)(j, undefined);
            } catch (e) {
              err = e;
              throw e;
            }
          }
        );
        expect(err).toBeInstanceOf(Error);
        expect(classifyJobCommandFailure(err, job.jobKey)).toBe('unknown');
        expect(counts.command).toBe(unknownSends(command));
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }

    for (const value of ['boom', 42, null, new TypeError('sync')]) {
      it(`${command}: synchronous fetch throw (${String(value)}) is outcome-unknown, no failJob`, async () => {
        let err: any;
        const counts = await runWorker(command, [{ syncThrow: () => value }], async (j) => {
          try {
            return await defaultHandler(command)(j, undefined);
          } catch (e) {
            err = e;
            throw e;
          }
        });
        expect(err).toBeInstanceOf(Error);
        expect(classifyJobCommandFailure(err, job.jobKey)).toBe('unknown');
        expect(counts.command).toBe(unknownSends(command));
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }

    for (const status of [429, 503]) {
      it(`${command}: ${status} whose body read aborts (transport timeout) is still retried`, async () => {
        const counts = await runWorker(command, [{ status, unreadable: 'abort' }, { status: 204 }]);
        expect(counts.command).toBe(2);
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }

    it(`${command}: 404 whose body read aborts is not-found, no failJob`, async () => {
      let err: any;
      const counts = await runWorker(command, [{ status: 404, unreadable: 'abort' }], async (j) => {
        try {
          return await defaultHandler(command)(j, undefined);
        } catch (e) {
          err = e;
          throw e;
        }
      });
      expect(classifyJobCommandFailure(err, job.jobKey)).toBe('not-found');
      expect(counts.command).toBe(1);
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });

    for (const status of [429, 503]) {
      it(`${command}: a retry woken after cancellation during ${status} backoff never reaches fetch`, async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
          let first: () => void = () => {};
          const answered = new Promise<void>((r) => {
            first = r;
          });
          const fetchMock = vi.fn(async () => {
            setTimeout(first, 0);
            return new Response(JSON.stringify({ title: 'X', status }), {
              status,
              headers: { 'Content-Type': 'application/problem+json' },
            });
          });
          const client: any = createCamundaClient({
            config: {
              CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
              CAMUNDA_AUTH_STRATEGY: 'NONE',
              CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
              CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 5000,
              CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 5000,
            } as any,
            // A transport that ignores abort signals entirely.
            fetch: fetchMock as unknown as typeof fetch,
          });
          const p: any = send(client, job.jobKey);
          await answered;
          p.cancel();
          await p.catch(() => {});
          // Advance past every retry delay; the woken retries must not invoke fetch.
          await vi.advanceTimersByTimeAsync(60_000);
          expect(fetchMock).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });
    }
  }
});

describe('job commands: unreadable error bodies keep classification with a custom authProvider', () => {
  for (const command of ['complete', 'fail', 'error'] as Command[]) {
    for (const status of [429, 503]) {
      it(`${command}: ${status} with an unreadable body is still retried`, async () => {
        useAuthProvider = true;
        try {
          const counts = await runWorker(command, [{ status, unreadable: true }, { status: 204 }]);
          expect(counts.command).toBe(2);
          if (command !== 'fail') expect(counts.failJob).toBe(0);
        } finally {
          useAuthProvider = false;
        }
      });
    }
    it(`${command}: 404 with an unreadable body is not-found`, async () => {
      useAuthProvider = true;
      try {
        const counts = await runWorker(command, [{ status: 404, unreadable: true }], async (j) => {
          const e: any = await defaultHandler(command)(j, undefined).catch((x: any) => x);
          expect(e?.status).toBe(404);
          expect(classifyJobCommandFailure(e)).toBe('not-found');
          throw e;
        });
        expect(counts.command).toBe(1);
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      } finally {
        useAuthProvider = false;
      }
    });
  }
});
