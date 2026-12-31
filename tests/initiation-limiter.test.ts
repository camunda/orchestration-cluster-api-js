import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { createLiveClock } from '../src/runtime/clock';
import { isBackpressureSdkError } from '../src/runtime/errors';
import { InitiationLimiter } from '../src/runtime/initiationLimiter';

afterEach(() => vi.useRealTimers());

const limiter = (maxInFlight: number, overflow: 'failFast' | 'block', maxWaitMs = 0) =>
  new InitiationLimiter({ maxInFlight, overflow, maxWaitMs });

const calls: Array<[string, (c: any) => Promise<unknown>]> = [
  ['createProcessInstance', (c) => c.createProcessInstance({ processDefinitionId: 'p' })],
  ['createDeployment', (c) => c.createDeployment({ resources: [new File(['<x/>'], 'p.bpmn')] })],
  ['publishMessage', (c) => c.publishMessage({ name: 'm', correlationKey: 'k' })],
  ['broadcastSignal', (c) => c.broadcastSignal({ signalName: 's', variables: {} })],
];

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

  it.each([1, 2, 100])('BLOCK admits a slot freed before the %i ms deadline', async (maxWaitMs) => {
    vi.useFakeTimers();
    const l = new InitiationLimiter(
      { maxInFlight: 1, overflow: 'block', maxWaitMs },
      createLiveClock()
    );
    await l.acquire();
    const waiting = l.acquire();
    await vi.advanceTimersByTimeAsync(maxWaitMs - 1);
    l.release();
    expect(await waiting).toBe(true);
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

describe('InitiationLimiter.configure', () => {
  it.each([
    ['maxWaitMs', { maxInFlight: 1, overflow: 'failFast', maxWaitMs: 5 }],
    ['overflow', { maxInFlight: 1, overflow: 'block', maxWaitMs: 0 }],
    ['a disabled spell', { maxInFlight: 0, overflow: 'failFast', maxWaitMs: 0 }],
  ] as const)('changing %s keeps the calls in flight counted', async (_l, next) => {
    const l = limiter(1, 'failFast');
    await l.acquire();
    l.configure(next);
    l.configure({ maxInFlight: 1, overflow: 'failFast', maxWaitMs: 0 });
    expect(await l.acquire()).toBe(false);
    l.release();
    expect(await l.acquire()).toBe(true);
  });

  it('counts calls admitted while disabled once a cap is set', async () => {
    const l = limiter(0, 'failFast');
    await l.acquire();
    await l.acquire();
    l.configure({ maxInFlight: 1, overflow: 'failFast', maxWaitMs: 0 });
    expect(await l.acquire()).toBe(false);
    l.release();
    expect(await l.acquire()).toBe(false);
    l.release();
    expect(await l.acquire()).toBe(true);
  });

  it('a raised cap admits waiters at once; FAIL_FAST rejects the rest', async () => {
    const l = limiter(1, 'block', 60_000);
    await l.acquire();
    const a = l.acquire();
    const b = l.acquire();
    l.configure({ maxInFlight: 2, overflow: 'block', maxWaitMs: 60_000 });
    expect(await a).toBe(true);
    l.configure({ maxInFlight: 2, overflow: 'failFast', maxWaitMs: 0 });
    expect(await b).toBe(false);
    expect(l.snapshot().inFlight).toBe(2);
  });

  it.each([
    ['shorter', 1_000, 100, 100],
    ['longer', 100, 1_000, 1_000],
  ])('a %s wait applies to calls already waiting', async (_l, before, after, expiresAt) => {
    vi.useFakeTimers();
    // Its own clock: the shared one still slews off the clock step an earlier fake-timer test left.
    const l = new InitiationLimiter(
      { maxInFlight: 1, overflow: 'block', maxWaitMs: before },
      createLiveClock()
    );
    await l.acquire();
    let done: boolean | undefined;
    void l.acquire().then((ok) => {
      done = ok;
    });
    await vi.advanceTimersByTimeAsync(50);
    l.configure({ maxInFlight: 1, overflow: 'block', maxWaitMs: after });
    await vi.advanceTimersByTimeAsync(expiresAt - 51);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(false);
  });
});

describe('InitiationLimiter: cancelled waiters', () => {
  it('an abort removes the waiter and its timer, and takes no slot', async () => {
    vi.useFakeTimers();
    const l = limiter(1, 'block', 60_000);
    await l.acquire();
    const ac = new AbortController();
    const waiting = l.acquire(ac.signal);
    const next = l.acquire();
    expect(vi.getTimerCount()).toBe(2);
    ac.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(1);
    l.release();
    expect(await next).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an already aborted call takes no slot', async () => {
    const l = limiter(1, 'failFast');
    const ac = new AbortController();
    ac.abort();
    await expect(l.acquire(ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(l.snapshot().inFlight).toBe(0);
  });
});

describe('client: limiter lifecycle', () => {
  const base = {
    CAMUNDA_REST_ADDRESS: 'http://localhost:1',
    CAMUNDA_AUTH_STRATEGY: 'NONE',
    CAMUNDA_SDK_INITIATION_MAX_IN_FLIGHT: '1',
  };
  function heldClient(config: Record<string, unknown>) {
    let answer!: () => void;
    const held = new Promise<void>((r) => {
      answer = r;
    });
    const state = { sent: 0 };
    const client: any = createCamundaClient({
      config: { ...base, ...config } as any,
      fetch: (async () => {
        state.sent++;
        await held;
        return new Response('{"title":"bad","status":400}', {
          status: 400,
          headers: { 'content-type': 'application/problem+json' },
        });
      }) as any,
    });
    return { client, state, answer };
  }

  it('configure() while a call is held keeps the cap', async () => {
    const { client, state, answer } = heldClient({});
    const first = client.publishMessage({ name: 'm', correlationKey: 'k' }).catch(() => {});
    await vi.waitFor(() => expect(state.sent).toBe(1));
    client.configure({ config: { CAMUNDA_SDK_INITIATION_MAX_WAIT_MS: '7' } });
    const err = await client
      .publishMessage({ name: 'm', correlationKey: 'k' })
      .catch((e: unknown) => e);
    expect(isBackpressureSdkError(err)).toBe(true);
    expect(state.sent).toBe(1);
    answer();
    await first;
  });

  it.each(calls)('%s: cancelling a queued call frees its waiter', async (_op, call) => {
    const { client, state, answer } = heldClient({
      CAMUNDA_SDK_INITIATION_OVERFLOW: 'BLOCK',
      CAMUNDA_SDK_INITIATION_MAX_WAIT_MS: '60000',
    });
    const first = call(client).catch(() => {});
    await vi.waitFor(() => expect(state.sent).toBe(1));
    const waiters = () => client._initiationLimiter.waiters.length;
    const queued: any = call(client);
    queued.catch(() => {});
    await vi.waitFor(() => expect(waiters()).toBe(1));
    queued.cancel();
    await expect(queued).rejects.toMatchObject({ name: 'CancelSdkError' });
    expect(waiters()).toBe(0);
    answer();
    await first;
    expect(state.sent).toBe(1);
  });

  it('cancelling during a retry backoff frees the slot', async () => {
    const client: any = createCamundaClient({
      config: {
        ...base,
        CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE: 'true',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 3,
        CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 60_000,
        CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 60_000,
      } as any,
      random: { next: () => 0.9 },
      fetch: (async () => new Response(null, { status: 503 })) as any,
      telemetry: { hooks: { retry: () => retried() } } as any,
    });
    let retried!: () => void;
    const backingOff = new Promise<void>((r) => {
      retried = r;
    });
    const p = client.publishMessage({ name: 'm', correlationKey: 'k' });
    p.catch(() => {});
    await backingOff;
    expect(client._initiationLimiter.snapshot().inFlight).toBe(1);
    p.cancel();
    await vi.waitFor(() => expect(client._initiationLimiter.snapshot().inFlight).toBe(0));
  });
});
