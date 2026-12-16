import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

// Hot path under cluster backpressure (#974): a producer whose creates are answered with
// 503 RESOURCE_EXHAUSTED problem+json must not pay for connection churn, per-attempt body
// serialisation or error stack formatting. These are deterministic budgets (counters, not
// wall-clock timings); `scripts/bench-503.ts` measures the CPU cost per attempt.

const PROBLEM = JSON.stringify({
  type: 'about:blank',
  title: 'RESOURCE_EXHAUSTED',
  status: 503,
  detail: 'Expected to handle REST API request, but request was rejected due to backpressure',
  instance: '/v2/process-instances',
});
const CREATED = JSON.stringify({
  processDefinitionId: 'p',
  processDefinitionVersion: 1,
  tenantId: '<default>',
  variables: {},
  processDefinitionKey: '2251799813685249',
  processInstanceKey: '2251799813685250',
  tags: [],
});

describe('503 backpressure hot path (#974)', () => {
  let server: http.Server;
  let base: string;
  let sockets = 0;
  let closedSockets = 0;
  let requests = 0;
  /** Number of leading 503 answers per call before a 201; Infinity = always 503. */
  let rejectFirst = Number.POSITIVE_INFINITY;
  let seenInCall = 0;
  let bodies: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c: string) => {
        body += c;
      });
      req.on('end', () => {
        requests++;
        seenInCall++;
        bodies.push(body);
        if (seenInCall <= rejectFirst) {
          res.writeHead(503, { 'content-type': 'application/problem+json' });
          res.end(PROBLEM);
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(CREATED);
        }
      });
    });
    // Idle sockets must not time out mid-run: a close here means the client dropped it.
    server.keepAliveTimeout = 120_000;
    server.on('connection', (socket) => {
      sockets++;
      // Count every close during the current test, including sockets reused from an earlier
      // test's keep-alive pool: churn on a reused socket is still churn.
      socket.on('close', () => {
        closedSockets++;
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  beforeEach(() => {
    sockets = 0;
    closedSockets = 0;
    requests = 0;
    seenInCall = 0;
    bodies = [];
    rejectFirst = Number.POSITIVE_INFINITY;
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

  // The cache lives at the shared client layer, keyed on the per-call signal every operation
  // gets from toCancelable, so it covers all body-carrying operations; two different ones here.
  it.each([
    [
      'createProcessInstance',
      (c: any, probe: unknown) =>
        c.createProcessInstance({ processDefinitionId: 'p', variables: { probe } }),
    ],
    [
      'publishMessage',
      (c: any, probe: unknown) =>
        c.publishMessage({ name: 'm', correlationKey: 'k', variables: { probe } }),
    ],
  ])(
    '%s serialises its request body once per call, not once per retry attempt',
    async (_op, invoke) => {
      rejectFirst = 4;
      let serialisations = 0;
      const probe = {
        toJSON() {
          serialisations++;
          return 'x';
        },
      };
      await invoke(client(5), probe);
      expect(requests).toBe(5);
      expect(serialisations).toBe(1);
    }
  );

  it('serialises again for a new call with the same (mutated) body object', async () => {
    rejectFirst = 0;
    const camunda = client(1);
    const variables: Record<string, unknown> = { n: 1 };
    const body = { processDefinitionId: 'p' as any, variables };
    await camunda.createProcessInstance(body);
    variables.n = 2;
    await camunda.createProcessInstance(body);
    expect(bodies.map((b) => JSON.parse(b).variables.n)).toEqual([1, 2]);
  });

  it('reuses keep-alive connections after 503 problem+json answers', async () => {
    const camunda = client(3);
    const concurrency = 8;
    const calls = 40;
    let started = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (started++ < calls) {
          await camunda
            .createProcessInstance({ processDefinitionId: 'p' as any, variables: { a: 1 } })
            .catch(() => undefined);
        }
      })
    );
    expect(requests).toBe(calls * 3);
    // No churn: every 503 answer returned its socket to the keep-alive pool. (undici may open
    // a few more sockets than the concurrency while a released socket is still being handed
    // back, but it never closes one.)
    expect(closedSockets).toBe(0);
    expect(sockets).toBeLessThanOrEqual(concurrency * 2);
  });

  it('formats no error stack traces on the 503 retry path', async () => {
    const camunda = client(3);
    // Warm up module loading (dynamic imports can format internal resolution errors).
    await camunda
      .createProcessInstance({ processDefinitionId: 'p' as any, variables: {} })
      .catch(() => undefined);
    const E = Error as unknown as { prepareStackTrace?: (e: Error, s: unknown[]) => unknown };
    const original = E.prepareStackTrace;
    let formatted = 0;
    E.prepareStackTrace = (e, s) => {
      formatted++;
      return original ? original(e, s) : `${e}`;
    };
    try {
      for (let i = 0; i < 20; i++) {
        await camunda
          .createProcessInstance({ processDefinitionId: 'p' as any, variables: {} })
          .catch(() => undefined);
      }
    } finally {
      E.prepareStackTrace = original;
    }
    expect(formatted).toBe(0);
  });
});
