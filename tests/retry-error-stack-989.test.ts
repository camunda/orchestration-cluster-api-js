import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { CamundaCore } from '../src/runtime/camundaCore';
import { DEFERRED_STACK } from '../src/runtime/errors';

// #989: a retryable 429/503 that the SDK retries internally must not capture a stack trace
// per attempt. The user-facing error built when retries run out must keep its type, fields and
// message, and still carry a useful stack. Every generated operation evaluates its response
// through CamundaCore._evaluateResponse, so the spy below sees each attempt's error for any
// operation; several different operations (POST with a body, GETs) are exercised.

type Answer = { status: number; body: Record<string, unknown> };
const exhausted503: Answer = {
  status: 503,
  body: {
    type: 'about:blank',
    title: 'RESOURCE_EXHAUSTED',
    status: 503,
    detail: 'Expected to handle REST API request, but request was rejected due to backpressure',
    instance: '/v2/x',
  },
};
const tooMany429: Answer = {
  status: 429,
  body: { type: 'about:blank', title: 'TOO_MANY_REQUESTS', status: 429, detail: 'slow down' },
};
const other503: Answer = {
  status: 503,
  body: { type: 'about:blank', title: 'UNAVAILABLE', status: 503, detail: 'down' },
};

const hasFrames = (stack: unknown) => typeof stack === 'string' && /\n\s+at /.test(stack);

describe('retryable HTTP errors build no stack per retried attempt (#989)', () => {
  let server: http.Server;
  let base: string;
  let answer: Answer = exhausted503;
  let requests = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests++;
        res.writeHead(answer.status, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    requests = 0;
  });

  function client(maxAttempts: number) {
    return createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: base,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: maxAttempts,
        // These ops are initiating calls: opt in to their 429/503 retry (#1023).
        CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: true,
        CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
        CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
        CAMUNDA_SDK_LOG_LEVEL: 'silent',
      } as any,
    });
  }

  /**
   * Records the error each attempt's response evaluation throws, and the `stack` each error had
   * straight out of the generated builder (before the lazy accessor replaces it) in `builtStacks`.
   */
  function spyAttempts() {
    const thrown: any[] = [];
    const builtStacks: unknown[] = [];
    const original = (CamundaCore.prototype as any)._evaluateResponse;
    vi.spyOn(CamundaCore.prototype as any, '_evaluateResponse').mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const build = args[2] as ((r: unknown) => Error | undefined) | undefined;
      if (typeof build === 'function') {
        args[2] = (r: unknown) => {
          const e = build(r);
          if (e) builtStacks.push(e.stack);
          return e;
        };
      }
      try {
        return original.apply(this, args);
      } catch (e) {
        thrown.push(e);
        throw e;
      }
    });
    return Object.assign(thrown, { builtStacks });
  }

  const operations: [string, (c: any) => Promise<unknown>][] = [
    ['createProcessInstance', (c) => c.createProcessInstance({ processDefinitionId: 'p' })],
    ['publishMessage', (c) => c.publishMessage({ name: 'm', correlationKey: 'k' })],
    ['getTopology', (c) => c.getTopology()],
    ['getLicense', (c) => c.getLicense()],
  ];

  for (const [label, retryable] of [
    ['503 RESOURCE_EXHAUSTED', exhausted503],
    ['429', tooMany429],
  ] as const) {
    it.each(operations)(
      `%s: ${label} attempts carry no stack; the final error does`,
      async (op, invoke) => {
        answer = retryable;
        const thrown = spyAttempts();
        const err: any = await invoke(client(4)).then(
          () => undefined,
          (e) => e
        );
        expect(requests).toBe(4);
        expect(thrown).toHaveLength(4);
        // The three swallowed attempts never got a stack; the last one is surfaced to the caller.
        // (checked via the deferred marker: reading `.stack` would materialize it lazily.)
        for (const attemptErr of thrown.slice(0, -1)) expect(attemptErr[DEFERRED_STACK]).toBe(true);
        // Construction itself captured no frames (guards the stackTraceLimit suppression).
        expect(thrown.builtStacks.length).toBe(thrown.length);
        for (const st of thrown.builtStacks) expect(hasFrames(st)).toBe(false);
        // The user-facing error is unchanged in shape and has a useful stack.
        expect(err).toBeInstanceOf(Error);
        // Initiating calls surface 429/503 as the typed backpressure error (#1023).
        expect(err.name).toBe(
          ['createProcessInstance', 'publishMessage'].includes(op)
            ? 'BackpressureSdkError'
            : 'HttpSdkError'
        );
        expect(err.status).toBe(retryable.status);
        expect(err.title).toBe(retryable.body.title);
        expect(err.detail).toBe(retryable.body.detail);
        expect(err.type).toBe('about:blank');
        expect(err.message).toBe(retryable.body.title);
        expect(hasFrames(err.stack)).toBe(true);
        expect(err.stack).toContain(String(retryable.body.title));
      }
    );
  }

  it('a non-retryable 503 keeps its stack (it is not retried)', async () => {
    answer = other503;
    const thrown = spyAttempts();
    const err: any = await client(4)
      .getTopology()
      .then(
        () => undefined,
        (e) => e
      );
    expect(requests).toBe(1);
    expect(thrown).toHaveLength(1);
    expect(err.name).toBe('HttpSdkError');
    expect(err.status).toBe(503);
    expect(err.title).toBe('UNAVAILABLE');
    expect(hasFrames(err.stack)).toBe(true);
  });

  // Retry decisions belong to the operation's classifier, not to the builder's `nonRetryable`
  // flag: these responses are flagged non-retryable by the builder yet retried, so they must
  // also build no stack per attempt.
  for (const [label, ans, invoke] of [
    [
      '500 with RESOURCE_EXHAUSTED title only (default classifier)',
      {
        status: 500,
        body: { type: 'about:blank', title: 'RESOURCE_EXHAUSTED', status: 500, detail: 'x' },
      },
      (c: any) => c.getTopology(),
    ],
    [
      '503 UNAVAILABLE on a job command',
      other503,
      (c: any) => c.completeJob({ jobKey: '2251799813685249' }),
    ],
  ] as const) {
    it(`${label}: retried attempts carry no stack; the final error does`, async () => {
      answer = ans as Answer;
      const thrown = spyAttempts();
      const err: any = await invoke(client(3)).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(requests).toBe(3);
      for (const attemptErr of thrown.slice(0, -1)) expect(attemptErr[DEFERRED_STACK]).toBe(true);
      // Construction itself captured no frames (guards the stackTraceLimit suppression).
      expect(thrown.builtStacks.length).toBe(thrown.length);
      for (const st of thrown.builtStacks) expect(hasFrames(st)).toBe(false);
      expect(err.name).toBe('HttpSdkError');
      expect(hasFrames(err.stack)).toBe(true);
    });
  }

  // Paths that surface the error without normalizeError (eventual-consistency polling) still
  // give the caller a stack: it materializes lazily on first read.
  for (const waitUpToMs of [0, 50]) {
    it(`eventual search (waitUpToMs ${waitUpToMs}) surfaces a 503 with a stack`, async () => {
      answer = exhausted503;
      const err: any = await client(1)
        .searchProcessInstances({}, { consistency: { waitUpToMs } })
        .then(
          () => undefined,
          (e: unknown) => e
        );
      expect(err).toBeInstanceOf(Error);
      expect(err.status).toBe(503);
      expect(hasFrames(err.stack)).toBe(true);
      expect(err.stack).toContain('RESOURCE_EXHAUSTED');
      expect(err[DEFERRED_STACK]).toBeUndefined();
    });
  }

  it('restores Error.stackTraceLimit after evaluating a response', async () => {
    answer = exhausted503;
    const before = Error.stackTraceLimit;
    await client(2)
      .getTopology()
      .catch(() => undefined);
    expect(Error.stackTraceLimit).toBe(before);
  });
});
