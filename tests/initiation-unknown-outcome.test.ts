// Non-idempotent creates after an unknown outcome
// (https://github.com/camunda/orchestration-cluster-api-js/issues/1051, Ada contract
// https://github.com/camunda/orchestration-cluster-api-ada/issues/87, `retry.json`):
// - default: a 5xx other than 503 (504, 502, 500) or a transport error after send is not
//   retried, and raises a typed OutcomeUnknownSdkError;
// - opt-in (CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME / retryUnknownOutcome): 502, 504 and a
//   transport error after send are retried with the HTTP retry backoff and budget.
// Covers every initiating operation, so a new create cannot silently skip the rule.
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient, isOutcomeUnknownSdkError, isSdkError } from '../src';
import { INITIATING_OPERATIONS } from '../src/runtime/retry';

const problem = (status: number, title = 'DEADLINE_EXCEEDED') =>
  new Response(JSON.stringify({ title, status, detail: 'timed out' }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

type Step = () => Response;
const networkAfterSend: Step = () => {
  throw new TypeError('fetch failed');
};

function sequence(steps: Step[]) {
  let i = 0;
  return vi.fn(async () => steps[Math.min(i++, steps.length - 1)]());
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

const settle = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e) => e
  );

describe('non-idempotent creates after an unknown outcome', () => {
  it('covers exactly the initiating operations', () => {
    expect([...INITIATING_OPERATIONS].sort()).toEqual(Object.keys(CALLS).sort());
  });

  const UNKNOWN: Array<[string, Step, number | undefined]> = [
    ['504', () => problem(504), 504],
    ['502', () => problem(502, 'Bad Gateway'), 502],
    ['500', () => problem(500, 'INTERNAL'), 500],
    ['transport error after send', networkAfterSend, undefined],
  ];

  for (const [opId, { call, success }] of Object.entries(CALLS)) {
    for (const [label, first, status] of UNKNOWN) {
      it(`${opId}: ${label} is not retried by default and raises OutcomeUnknownSdkError`, async () => {
        const fetch = sequence([first, () => ok(success)]);
        const err: any = await settle(call(client(fetch)));
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(isOutcomeUnknownSdkError(err)).toBe(true);
        expect(isSdkError(err)).toBe(true);
        expect(err.name).toBe('OutcomeUnknownSdkError');
        expect(err.outcomeUnknown).toBe(true);
        expect(err.operationId).toBe(opId);
        expect(err.attempts).toBe(1);
        expect(err.status).toBe(status);
        expect(err.message).toMatch(/outcome unknown/);
      });
    }

    for (const [label, first] of [
      ['504', () => problem(504)],
      ['502', () => problem(502, 'Bad Gateway')],
      ['transport error after send', networkAfterSend],
    ] as Array<[string, Step]>) {
      it(`${opId}: ${label} is retried with the opt-in env var and succeeds`, async () => {
        const fetch = sequence([first, () => ok(success)]);
        await expect(
          call(client(fetch, { CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: true }))
        ).resolves.toBeDefined();
        expect(fetch).toHaveBeenCalledTimes(2);
      });
    }

    it(`${opId}: opt-in client option; spent budget still raises OutcomeUnknownSdkError`, async () => {
      const fetch = sequence([() => problem(504)]);
      const err: any = await settle(call(client(fetch, {}, { retryUnknownOutcome: true })));
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(isOutcomeUnknownSdkError(err)).toBe(true);
      expect(err.attempts).toBe(3);
      expect(err.status).toBe(504);
    });

    it(`${opId}: opt-in does not retry a 500 (only 0/502/504, as the kernel)`, async () => {
      const fetch = sequence([() => problem(500, 'INTERNAL'), () => ok(success)]);
      const err: any = await settle(
        call(client(fetch, { CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: true }))
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(isOutcomeUnknownSdkError(err)).toBe(true);
    });

    it(`${opId}: the client option wins over the env-style config`, async () => {
      const fetch = sequence([() => problem(504), () => ok(success)]);
      const err: any = await settle(
        call(
          client(fetch, { CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: true }, { retryUnknownOutcome: false })
        )
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(isOutcomeUnknownSdkError(err)).toBe(true);
    });

    it(`${opId}: a later rejection after an unknown attempt stays outcome-unknown`, async () => {
      const fetch = sequence([() => problem(504), () => problem(400, 'INVALID_ARGUMENT')]);
      const err: any = await settle(
        call(client(fetch, { CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: true }))
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(isOutcomeUnknownSdkError(err)).toBe(true);
      expect(err.status).toBe(400);
    });
  }

  it('an idempotent read is not affected: a 504 never becomes OutcomeUnknownSdkError', async () => {
    // Searches are not creates: the default classifier and error typing govern them unchanged.
    const fetch = sequence([() => problem(504)]);
    const err: any = await settle(client(fetch).getTopology());
    expect(fetch).toHaveBeenCalled();
    expect(err).toBeDefined();
    expect(isOutcomeUnknownSdkError(err)).toBe(false);
  });
});

describe('create outcome classification edge cases (#1051 review)', () => {
  for (const [opId, { call }] of Object.entries(CALLS)) {
    it(`${opId}: 500 RESOURCE_EXHAUSTED only is a broker rejection, not an unknown outcome`, async () => {
      for (const retries of [1, 3]) {
        const fetch = sequence([() => problem(500, 'RESOURCE_EXHAUSTED')]);
        const err = await settle(
          call(client(fetch, { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: retries }))
        );
        expect(err).toBeTruthy();
        expect(isOutcomeUnknownSdkError(err)).toBe(false);
      }
    });
  }
});

describe('caller cancellation vs status-bearing abort', () => {
  it('only a statusless AbortError or CancelSdkError is a caller cancellation', async () => {
    const { isCallerCancellation, isCreateOutcomeUnknown } = await import('../src/runtime/retry');
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    const abortWithStatus = (s: number) =>
      Object.assign(new Error('body timeout'), { name: 'AbortError', status: s });
    expect(isCallerCancellation(abort)).toBe(true);
    expect(isCallerCancellation({ name: 'CancelSdkError' })).toBe(true);
    for (const s of [502, 504]) {
      expect(isCallerCancellation(abortWithStatus(s))).toBe(false);
      expect(isCreateOutcomeUnknown(abortWithStatus(s))).toBe(true);
    }
    expect(isCreateOutcomeUnknown(abort)).toBe(false);
  });
});

// A transport abort while reading a successful response body (caller never cancelled) is an
// unknown outcome, not a cancellation; a failed credential lookup carrying a 5xx status never
// reached the transport, so it is not an unknown outcome (#1060 review).
const abortingBody = (): Response => {
  const body = new ReadableStream({
    start(c) {
      c.error(Object.assign(new Error('body read timeout'), { name: 'AbortError' }));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
};

describe('create provenance: transport body aborts and pre-send failures', () => {
  for (const [opId, { call, success }] of Object.entries(CALLS)) {
    it(`${opId}: a 2xx body-read abort without caller cancel is outcome-unknown`, async () => {
      const fetch = sequence([abortingBody]);
      const err: any = await settle(call(client(fetch)));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(isOutcomeUnknownSdkError(err)).toBe(true);
    });

    it(`${opId}: a 2xx body-read abort is retried with the opt-in`, async () => {
      const fetch = sequence([abortingBody, () => ok(success)]);
      await call(client(fetch, { CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: true }));
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    for (const status of [500, 502, 504]) {
      it(`${opId}: an auth lookup failing with ${status} is not an unknown outcome`, async () => {
        for (const optIn of [false, true]) {
          const fetch = sequence([() => ok(success)]);
          const authErr = Object.assign(new Error('token endpoint failed'), { status });
          const err: any = await settle(
            call(
              client(
                fetch,
                { CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: optIn },
                { authProvider: { getAuthHeaders: async () => Promise.reject(authErr) } }
              )
            )
          );
          expect(fetch).not.toHaveBeenCalled();
          expect(err).toBeTruthy();
          expect(isOutcomeUnknownSdkError(err)).toBe(false);
        }
      });
    }
  }
});
