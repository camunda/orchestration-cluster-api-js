// Initiating calls on 429/503 (https://github.com/camunda/orchestration-cluster-api-js/issues/1023,
// Ada contract rows `initiate.fail-fast` / `initiate.retry-backpressure`,
// https://github.com/camunda/orchestration-cluster-api-ada/issues/99):
// - default: sent once, typed BackpressureSdkError;
// - opt-in (CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE / retryInitiationBackpressure): retried
//   with the HTTP retry backoff and budget; a spent budget still raises BackpressureSdkError.
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient, isBackpressureSdkError } from '../src';
import { executeInitiationWithRetry, INITIATING_OPERATIONS } from '../src/runtime/retry';

const problem = (status: number, title = 'RESOURCE_EXHAUSTED') =>
  new Response(JSON.stringify({ title, status, detail: 'busy' }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function sequence(responses: Array<() => Response>) {
  let i = 0;
  return vi.fn(async () => responses[Math.min(i++, responses.length - 1)]());
}

function client(
  fetch: any,
  extra: Record<string, unknown> = {},
  opts: Record<string, unknown> = {}
) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'https://example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 3,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
      ...extra,
    } as any,
    fetch,
    ...opts,
  } as any);
}

/** Every initiating operation, with a minimal call and a success body. */
const CALLS: Record<string, { call: (c: any) => Promise<unknown>; success: unknown }> = {
  createProcessInstance: {
    call: (c) => c.createProcessInstance({ processDefinitionId: 'p' }),
    success: { processInstanceKey: '2251799813685249', processDefinitionKey: '1' },
  },
  createDeployment: {
    call: (c) =>
      c.createDeployment({
        resources: [new File(['<xml/>'], 'p.bpmn', { type: 'application/xml' })],
      }),
    success: { deploymentKey: '1', tenantId: '<default>', deployments: [] },
  },
  publishMessage: {
    call: (c) => c.publishMessage({ name: 'm', correlationKey: 'k' }),
    success: { messageKey: '1', tenantId: '<default>' },
  },
  broadcastSignal: {
    call: (c) => c.broadcastSignal({ signalName: 's' }),
    success: { signalKey: '1', tenantId: '<default>' },
  },
};

describe('initiating calls on 429/503', () => {
  it('covers exactly the initiating operations', () => {
    expect([...INITIATING_OPERATIONS].sort()).toEqual(Object.keys(CALLS).sort());
  });

  for (const [opId, { call, success }] of Object.entries(CALLS)) {
    for (const status of [429, 503]) {
      it(`${opId}: ${status} fails fast by default with a typed backpressure error`, async () => {
        const fetch = sequence([() => problem(status), () => ok(success)]);
        const c = client(fetch);
        expect(c.getBackpressureState().severity).toBe('healthy');
        const err: any = await call(c).then(
          () => undefined,
          (e) => e
        );
        expect(fetch).toHaveBeenCalledTimes(1);
        // The kernel routes creates away from the HTTP gate: their 429/503 never throttles
        // activations or other calls (Ada `routeOutcome`).
        expect(c.getBackpressureState().severity).toBe('healthy');
        expect(isBackpressureSdkError(err)).toBe(true);
        expect(err.name).toBe('BackpressureSdkError');
        expect(err.status).toBe(status);
        expect(err.operationId).toBe(opId);
        expect(err.attempts).toBe(1);
        expect(err.exhausted).toBeUndefined();
        expect(err.outcomeUnknown).toBeUndefined();
      });

      it(`${opId}: ${status} is retried with the opt-in env var and succeeds on recovery`, async () => {
        const fetch = sequence([() => problem(status), () => problem(status), () => ok(success)]);
        await expect(
          call(client(fetch, { CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: true }))
        ).resolves.toBeDefined();
        expect(fetch).toHaveBeenCalledTimes(3);
      });
    }

    it(`${opId}: opt-in client option; spent budget still raises the backpressure error`, async () => {
      const fetch = sequence([() => problem(503)]);
      const err: any = await call(client(fetch, {}, { retryInitiationBackpressure: true })).then(
        () => undefined,
        (e) => e
      );
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(isBackpressureSdkError(err)).toBe(true);
      expect(err.attempts).toBe(3);
      expect(err.exhausted).toBe(true);
    });
  }

  // The same routing holds on the final/only attempt (single attempt via config, per-call
  // retry: false, spent budget).
  for (const status of [429, 503]) {
    for (const [label, extra, callOpts] of [
      ['maxAttempts=1', { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1 }, undefined],
      ['retry: false', {}, { retry: false }],
      ['opt-in budget spent', { CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: true }, undefined],
    ] as const) {
      it(`${status} on the only/final attempt (${label}) is raised and leaves the HTTP gate alone`, async () => {
        const fetch = sequence([() => problem(status)]);
        const c = client(fetch, extra as any);
        const err: any = await c
          .createProcessInstance({ processDefinitionId: 'p' } as any, callOpts as any)
          .then(
            () => undefined,
            (e: any) => e
          );
        expect(isBackpressureSdkError(err)).toBe(true);
        expect(c.getBackpressureState().severity).toBe('healthy');
      });
    }
  }

  it('the client option wins over the env-style config', async () => {
    const fetch = sequence([() => problem(429), () => ok(CALLS.publishMessage.success)]);
    const c = client(
      fetch,
      { CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: true },
      { retryInitiationBackpressure: false }
    );
    await expect(CALLS.publishMessage.call(c)).rejects.toSatisfy(isBackpressureSdkError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('a per-call retry override bounds the opt-in budget', async () => {
    const fetch = sequence([() => problem(429)]);
    const c: any = client(fetch, { CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: true });
    await expect(
      c.createProcessInstance({ processDefinitionId: 'p' }, { retry: { maxAttempts: 2 } })
    ).rejects.toSatisfy(isBackpressureSdkError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('non-initiating calls keep retrying 429 by default', async () => {
    const fetch = sequence([() => problem(429), () => ok({ brokers: [] })]);
    await (client(fetch) as any).getTopology();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('other statuses on an initiating call are not backpressure errors', async () => {
    const fetch = sequence([() => problem(400, 'INVALID_ARGUMENT')]);
    const err: any = await CALLS.createProcessInstance.call(client(fetch)).then(
      () => undefined,
      (e) => e
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(err.name).toBe('HttpSdkError');
  });
});

// Decision cases from Ada spec/traces/initiation.json (`step` events, at
// https://github.com/camunda/orchestration-cluster-api-ada/commit/73f2d5999358bc5237595f630a50d010be9f26b4).
describe('executeInitiationWithRetry: Ada initiation decision cases', () => {
  /** Attempts made when every answer is `status`. */
  const attempts = async (status: number, retryBackpressure: boolean) => {
    const op = vi.fn(async () => {
      throw Object.assign(new Error(String(status)), { status });
    });
    await executeInitiationWithRetry(op, {
      opId: 'publishMessage',
      policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
      retryBackpressure,
      retryUnknownOutcome: false,
    }).catch(() => undefined);
    return op.mock.calls.length;
  };
  for (const status of [429, 503]) {
    it(`${status}: gives up by default, retried with the opt-in`, async () => {
      expect(await attempts(status, false)).toBe(1);
      expect(await attempts(status, true)).toBe(3);
    });
  }
  for (const status of [400, 404, 500, 502, 504]) {
    it(`${status}: never retried by the backpressure opt-in`, async () => {
      expect(await attempts(status, false)).toBe(1);
      expect(await attempts(status, true)).toBe(1);
    });
  }
});

// A network failure after the request may have been sent leaves a non-idempotent initiating
// call's outcome unknown even when the retry is answered with 429/503: it must not be reported
// as a (safe-to-retry) BackpressureSdkError. (5xx answers to these calls are not retried.)
describe('initiating calls: unknown outcome wins over a later 429/503', () => {
  const firsts = ['network'] as const;
  for (const [opId, { call }] of Object.entries(CALLS))
    for (const first of firsts)
      for (const status of [429, 503])
        for (const optIn of [false, true]) {
          it(`${opId}: ${first} then ${status} (opt-in=${optIn}) is outcomeUnknown`, async () => {
            let n = 0;
            const fetch = vi.fn(async () => {
              if (n++ === 0) throw new TypeError('fetch failed');
              return problem(status);
            });
            // The network error after send is retried only under the unknown-outcome opt-in
            // (#1051); without it the call stops at once (see initiation-unknown-outcome).
            const c = client(fetch, {
              CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: optIn,
              CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: true,
            });
            const err: any = await call(c).then(
              () => undefined,
              (e) => e
            );
            expect(fetch).toHaveBeenCalledTimes(optIn ? 3 : 2);
            expect(err).toBeDefined();
            expect(isBackpressureSdkError(err)).toBe(false);
            expect(err.outcomeUnknown).toBe(true);
            expect(err.name).toBe('OutcomeUnknownSdkError');
          });
        }
});
