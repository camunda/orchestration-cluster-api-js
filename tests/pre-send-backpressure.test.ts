import { describe, expect, it } from 'vitest';
import { createCamundaClient, isBackpressureSdkError } from '../src';
import { backpressureStatusOf } from '../src/runtime/retry';
import { markPreSend } from '../src/runtime/sendTracking';
import { WorkerActivation } from '../src/runtime/workerActivation';

/** A failure before the request was sent carries no broker signal, whatever status it has. */
const preSend = (status: number, extra: object = {}) => {
  const e = Object.assign(new Error('credential lookup failed'), { status, ...extra });
  markPreSend(e);
  return e;
};

const clientWith = (sent: { n: number }) =>
  createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:1',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
    } as any,
    authProvider: {
      getAuthHeaders: async () => {
        throw Object.assign(new Error('token endpoint busy'), { status: 503 });
      },
    },
    fetch: (async () => {
      sent.n++;
      return new Response(null, { status: 204 });
    }) as any,
  } as any) as any;

describe('pre-send failures are not backpressure', () => {
  it.each([
    [429, {}],
    [503, {}],
    [500, { title: 'RESOURCE_EXHAUSTED' }],
  ])('status %i reports 0 to the gate, also when wrapped', (status, extra) => {
    const e = preSend(status, extra);
    expect(backpressureStatusOf(e)).toBe(0);
    expect(backpressureStatusOf(Object.assign(new Error('w', { cause: e }), { status }))).toBe(0);
  });

  it('a credential lookup 503 does not throttle the shared gate', async () => {
    const sent = { n: 0 };
    const c = clientWith(sent);
    const before = c.getBackpressureState();
    for (let i = 0; i < 5; i++) await c.getTopology().catch(() => {});
    expect(sent.n).toBe(0);
    expect(c.getBackpressureState()).toEqual(before);
  });

  it('a credential lookup 503 on an initiating call is not a BackpressureSdkError', async () => {
    const c = clientWith({ n: 0 });
    const e = await c
      .publishMessage({ name: 'm', correlationKey: 'k' })
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(Error);
    expect(isBackpressureSdkError(e)).toBe(false);
  });

  it('does not lower the worker activation limit', () => {
    const a = new WorkerActivation({ capacity: 32, observeOnly: false });
    const before = a.activationLimit;
    a.onActivationError(preSend(503));
    expect(a.activationLimit).toBe(before);
    a.onActivationError(Object.assign(new Error('busy'), { status: 503 }));
    expect(a.activationLimit).toBeLessThan(before);
  });
});
