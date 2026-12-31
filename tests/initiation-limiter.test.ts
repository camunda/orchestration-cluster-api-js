import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { isBackpressureSdkError } from '../src/runtime/errors';
import { InitiationLimiter } from '../src/runtime/initiationLimiter';

afterEach(() => vi.useRealTimers());

const limiter = (maxInFlight: number, overflow: 'failFast' | 'block', maxWaitMs = 0) =>
  new InitiationLimiter({ maxInFlight, overflow, maxWaitMs });

describe('InitiationLimiter', () => {
  it('admits everything when disabled', async () => {
    const l = limiter(0, 'failFast');
    for (let i = 0; i < 500; i++) expect(await l.acquire()).toBe(true);
  });

  it('FAIL_FAST rejects at the cap and admits again after a release', async () => {
    const l = limiter(2, 'failFast');
    expect([await l.acquire(), await l.acquire(), await l.acquire()]).toEqual([true, true, false]);
    l.release();
    expect(await l.acquire()).toBe(true);
  });

  it('BLOCK admits waiters in order, one per release', async () => {
    const l = limiter(1, 'block', 60_000);
    await l.acquire();
    const order: string[] = [];
    const a = l.acquire().then((ok) => order.push(`a:${ok}`));
    const b = l.acquire().then((ok) => order.push(`b:${ok}`));
    l.release();
    await a;
    expect(order).toEqual(['a:true']);
    expect(l.snapshot().inFlight).toBe(1);
    l.release();
    await b;
    expect(order).toEqual(['a:true', 'b:true']);
  });

  it('BLOCK rejects a waiter whose wait expired and frees nothing it did not hold', async () => {
    vi.useFakeTimers();
    const l = limiter(1, 'block', 100);
    await l.acquire();
    const waiting = l.acquire();
    await vi.advanceTimersByTimeAsync(100);
    expect(await waiting).toBe(false);
    expect(l.snapshot().inFlight).toBe(1);
    l.release();
    expect(l.snapshot().inFlight).toBe(0);
    expect(await l.acquire()).toBe(true);
  });
});

describe('client: CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT is enforced', () => {
  const calls: Array<[string, (c: any) => Promise<unknown>]> = [
    ['createProcessInstance', (c) => c.createProcessInstance({ processDefinitionId: 'p' })],
    ['createDeployment', (c) => c.createDeployment({ resources: [new File(['<x/>'], 'p.bpmn')] })],
    ['publishMessage', (c) => c.publishMessage({ name: 'm', correlationKey: 'k' })],
    ['broadcastSignal', (c) => c.broadcastSignal({ signalName: 's', variables: {} })],
  ];

  it.each(calls)('%s over the cap is rejected without being sent', async (_op, call) => {
    let answer!: () => void;
    const held = new Promise<void>((r) => {
      answer = r;
    });
    let sent = 0;
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:1',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT: '1',
      } as any,
      fetch: (async () => {
        sent++;
        await held;
        return new Response('{"title":"bad","status":400}', {
          status: 400,
          headers: { 'content-type': 'application/problem+json' },
        });
      }) as any,
    });
    const first = call(c).catch(() => undefined);
    await vi.waitFor(() => expect(sent).toBe(1));
    const err: any = await call(c).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(isBackpressureSdkError(err)).toBe(true);
    expect(err).toMatchObject({ status: 429, attempts: 0 });
    expect(sent).toBe(1);
    answer();
    await first; // a failed call frees its slot
    await call(c).catch(() => undefined);
    expect(sent).toBe(2);
  });
});
