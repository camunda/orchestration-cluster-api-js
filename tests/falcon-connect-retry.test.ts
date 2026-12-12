import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon connect timeout + retry with backoff (issue #860).
 *
 * A slow `welcome` from a busy gateway is not evidence that WebSocket upgrades are
 * blocked: forced `falcon` retries until connected (never REST), `auto` falls back to
 * REST and moves workers to Falcon once a background re-probe connects, and the
 * handshake timeout is configurable via CAMUNDA_FALCON_CONNECT_TIMEOUT_MS.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const nanoTopology = { brokers: [], nano: { engine: 'nanobpmn', falconPath: '/falcon' } };

function client(
  transport: string,
  extra: Record<string, string> = {},
  random?: { next: () => number }
) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    calls.push(url);
    if (url.endsWith('/v2/topology')) return json(nanoTopology);
    if (url.endsWith('/v2/jobs/activation')) {
      await new Promise((r) => setTimeout(r, 20));
      return json({ jobs: [] });
    }
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://nano:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_WORKER_TRANSPORT: transport,
      ...extra,
    } as any,
    fetch: fetchMock as any,
    ...(random ? { random } : {}),
  } as any);
  const activations = () => calls.filter((u) => u.endsWith('/jobs/activation')).length;
  return { c, calls, activations };
}

/**
 * Wait (advancing fake time in steps) until the `index`-th socket (0-based) has been opened.
 * Addressed by index, not "the next one", so a socket opened while the test awaited something
 * else is never skipped.
 */
async function socketAt(index: number, stepMs = 100, maxMs = 120_000): Promise<FakeWebSocket> {
  for (let t = 0; t <= maxMs && FakeWebSocket.instances.length <= index; t += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  expect(FakeWebSocket.instances.length).toBeGreaterThan(index);
  return FakeWebSocket.instances[index];
}

// The worker reaches the transport through a dynamic import('./transport'), which resolves in
// real time (module loading), not fake time. socketAt() bounds its wait in fake time, so on a
// cold module cache the whole fake budget could elapse before the first socket exists. Load
// the module up front so every test's first socket depends only on fake time.
beforeAll(async () => {
  await import('../src/runtime/falcon/transport');
});

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

async function deferredUpgradeScenario() {
  let releaseActivation!: () => void;
  let activationCalls = 0;
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    if (url.endsWith('/v2/topology')) return json(nanoTopology);
    if (url.endsWith('/v2/jobs/activation')) {
      activationCalls++;
      if (activationCalls === 1) {
        await new Promise<void>((r) => {
          releaseActivation = r;
        });
        return json({
          jobs: [
            {
              jobKey: '1',
              type: 'a',
              processInstanceKey: '2',
              processDefinitionKey: '3',
              processDefinitionVersion: 1,
              bpmnProcessId: 'p',
              elementId: 'e',
              elementInstanceKey: '4',
              worker: 'w',
              retries: 1,
              deadline: Date.now() + 60_000,
              variables: {},
              customHeaders: {},
              tenantId: '<default>',
              kind: 'BPMN_ELEMENT',
              listenerEventType: 'UNSPECIFIED',
              processDefinitionId: 'p',
              rootProcessInstanceKey: null,
              tags: [],
            },
          ],
        });
      }
      return json({ jobs: [] });
    }
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://nano:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_WORKER_TRANSPORT: 'auto',
    } as any,
    fetch: fetchMock as any,
  });
  let handled = 0;
  const w = c.createJobWorker({
    jobType: 'a',
    maxParallelJobs: 1,
    jobHandler: () => {
      handled++;
      return new Promise(() => {}) as any;
    },
  });
  const first = await socketAt(0, 1);
  first.onerror?.();
  await vi.waitFor(() => expect(activationCalls).toBe(1));
  const second = await socketAt(1);
  await vi.advanceTimersByTimeAsync(1);
  second.serverSend({ type: 'welcome', heartbeatMs: 0 });
  await vi.waitFor(() => expect(w.transport).toBe('falcon'));
  await vi.advanceTimersByTimeAsync(100);
  expect(second.sentOfType('subscribe')).toHaveLength(0);
  return {
    c,
    w,
    fetchMock,
    second,
    release: () => releaseActivation(),
    activationCalls: () => activationCalls,
    handled: () => handled,
  };
}

describe('Falcon connect timeout and retry (#860)', () => {
  it('forced falcon: handshakes that miss the window are retried until connected; no REST activation', async () => {
    const { c, calls, activations } = client('falcon', {
      CAMUNDA_FALCON_CONNECT_TIMEOUT_MS: '1000',
    });
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    // First N=2 attempts: the gateway is too busy to send `welcome` in time.
    for (let i = 0; i < 2; i++) {
      const ws = await socketAt(i);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ws.closedWith).toBe(4408);
      expect(w.transport).toBe('pending');
    }
    const ws = await socketAt(2);
    await vi.advanceTimersByTimeAsync(1);
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    expect(w.transport).toBe('falcon');
    expect(activations()).toBe(0);
    expect(calls.filter((u) => u.endsWith('/topology'))).toHaveLength(0);
    c.stopAllWorkers();
  });

  it('forced falcon: the configured connect timeout is honoured', async () => {
    const { c } = client('falcon', { CAMUNDA_FALCON_CONNECT_TIMEOUT_MS: '2500' });
    c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const ws = await socketAt(0, 1);
    await vi.advanceTimersByTimeAsync(2400);
    expect(ws.closedWith).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(ws.closedWith).toBe(4408);
    c.stopAllWorkers();
  });

  it('forced falcon: the default connect timeout is 30s', async () => {
    const { c } = client('falcon');
    c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const ws = await socketAt(0, 1);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(ws.closedWith).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(ws.closedWith).toBe(4408);
    c.stopAllWorkers();
  });

  it('auto: a transient handshake failure falls back to REST, then returns to Falcon after re-probe', async () => {
    // Default 30s handshake window, so the re-probe socket cannot time out while the test
    // awaits REST activity; the first attempt fails outright (connect error).
    const { c, activations } = client('auto');
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const first = await socketAt(0, 1);
    first.onerror?.();
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    await vi.waitFor(() => expect(activations()).toBeGreaterThan(0));
    // Background re-probe: this time the gateway answers.
    const second = await socketAt(1);
    await vi.advanceTimersByTimeAsync(1);
    second.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(second.sentOfType('subscribe')).toHaveLength(1));
    expect(w.transport).toBe('falcon');
    // REST polling has stopped.
    await vi.advanceTimersByTimeAsync(100);
    const settled = activations();
    await vi.advanceTimersByTimeAsync(2000);
    expect(activations()).toBe(settled);
    expect(FakeWebSocket.instances).toHaveLength(2);
    // A worker created after the upgrade selects Falcon directly.
    const w2 = c.createJobWorker({ jobType: 'b', jobHandler: (j) => j.complete() });
    await vi.waitFor(() => expect(second.sentOfType('subscribe')).toHaveLength(2));
    expect(w2.transport).toBe('falcon');
    expect(FakeWebSocket.instances).toHaveLength(2);
    c.stopAllWorkers();
    expect(second.closedWith).toBe(1000);
  });

  it('stop during retry backoff: no socket is opened afterwards', async () => {
    // Deterministic: pure fake time (no real-time drift) and a fixed jitter, so the first
    // retry backoff (0.5 * 500ms = 250ms) is provably still pending when stopAllWorkers runs.
    // Previously shouldAdvanceTime + live jitter let a near-zero backoff elapse in real time
    // before stop(), opening the retry socket before the stop (test defect, not product).
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const mode of ['falcon', 'auto']) {
      FakeWebSocket.reset();
      const { c } = client(mode, {}, { next: () => 0.5 });
      c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
      const ws = await socketAt(0, 1);
      ws.onerror?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeWebSocket.instances).toHaveLength(1);
      c.stopAllWorkers();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    }
  });

  it('a 401/403 upgrade rejection (ws "Unexpected server response") is fatal: never retried', async () => {
    for (const [mode, status] of [
      ['falcon', 401],
      ['falcon', 403],
      ['auto', 401],
      ['auto', 403],
    ] as const) {
      FakeWebSocket.reset();
      const { c } = client(mode);
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
      const ws = await socketAt(0, 1);
      (ws.onerror as ((ev: unknown) => void) | undefined)?.({
        message: `Unexpected server response: ${status}`,
      } as any);
      // The first retry backoff is < FALCON_CONNECT_RETRY_BASE_MS (500ms), so 5s of fake time
      // deterministically covers it (a longer window only spins the auto worker's REST polls).
      await vi.advanceTimersByTimeAsync(5_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
      if (mode === 'auto') expect(w.transport).toBe('rest');
      else expect(w.transport).not.toBe('falcon');
      c.stopAllWorkers();
    }
  });

  it('a non-auth upgrade rejection (e.g. 502) is still retried', async () => {
    const { c } = client('falcon');
    c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const ws = await socketAt(0, 1);
    (ws.onerror as ((ev: unknown) => void) | undefined)?.({
      message: 'Unexpected server response: 502',
    } as any);
    await socketAt(1);
    c.stopAllWorkers();
  });

  it('a reconfigured connect timeout applies to the next attempt of a running retry loop', async () => {
    const base = {
      CAMUNDA_REST_ADDRESS: 'http://nano:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_WORKER_TRANSPORT: 'falcon',
    };
    // Pin the full-jitter retry backoff near its 500 ms ceiling and reconfigure as soon as
    // attempt 1 has timed out. With a live random source the backoff can be ~0 ms, so attempt 2
    // could start (reading the old 1000 ms bound) inside the same timer advance, before
    // configure() ran — a race, not a product defect.
    const { c } = client(
      'falcon',
      { CAMUNDA_FALCON_CONNECT_TIMEOUT_MS: '1000' },
      { next: () => 0.99 }
    );
    c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const first = await socketAt(0, 1);
    for (let t = 0; t < 2000 && first.closedWith === undefined; t++) {
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(first.closedWith).toBe(4408);
    expect(FakeWebSocket.instances).toHaveLength(1);
    (c as any).configure({ config: { ...base, CAMUNDA_FALCON_CONNECT_TIMEOUT_MS: '30000' } });
    const second = await socketAt(1, 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(second.closedWith).toBeUndefined();
    c.stopAllWorkers();
  });

  it('auto upgrade during the startup jitter keeps the remaining jitter before subscribing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    // Jitter = 0.5 * 20s = 10s, drawn at start().
    const { c, activations } = client('auto', {}, { next: () => 0.5 });
    const w = c.createJobWorker({
      jobType: 'a',
      startupJitterMaxSeconds: 20,
      jobHandler: (j) => j.complete(),
    });
    const first = await socketAt(0, 1);
    first.onerror?.();
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    const second = await socketAt(1);
    second.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(w.transport).toBe('falcon'));
    await vi.advanceTimersByTimeAsync(100);
    // Still inside the 10s jitter: neither transport may take jobs yet.
    expect(second.sentOfType('subscribe')).toHaveLength(0);
    expect(activations()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(second.sentOfType('subscribe')).toHaveLength(1));
    c.stopAllWorkers();
  });

  it('auto upgrade while a REST activation is in flight subscribes only after it settled', async () => {
    let releaseActivation!: () => void;
    let activationCalls = 0;
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.endsWith('/v2/topology')) return json(nanoTopology);
      if (url.endsWith('/v2/jobs/activation')) {
        activationCalls++;
        if (activationCalls === 1) {
          await new Promise<void>((r) => {
            releaseActivation = r;
          });
          return json({
            jobs: [
              {
                jobKey: '1',
                type: 'a',
                processInstanceKey: '2',
                processDefinitionKey: '3',
                processDefinitionVersion: 1,
                bpmnProcessId: 'p',
                elementId: 'e',
                elementInstanceKey: '4',
                worker: 'w',
                retries: 1,
                deadline: Date.now() + 60_000,
                variables: {},
                customHeaders: {},
                tenantId: '<default>',
                kind: 'BPMN_ELEMENT',
                listenerEventType: 'UNSPECIFIED',
                processDefinitionId: 'p',
                rootProcessInstanceKey: null,
                tags: [],
              },
            ],
          });
        }
        return json({ jobs: [] });
      }
      return new Response(null, { status: 204 });
    });
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'auto',
      } as any,
      fetch: fetchMock as any,
    });
    let handled = 0;
    const w = c.createJobWorker({
      jobType: 'a',
      maxParallelJobs: 1,
      jobHandler: () => {
        handled++;
        return new Promise(() => {}) as any;
      },
    });
    const first = await socketAt(0, 1);
    first.onerror?.();
    await vi.waitFor(() => expect(activationCalls).toBe(1));
    const second = await socketAt(1);
    await vi.advanceTimersByTimeAsync(1);
    second.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(w.transport).toBe('falcon'));
    await vi.advanceTimersByTimeAsync(100);
    // REST activation still pending: no Falcon subscription (it could push past capacity).
    expect(second.sentOfType('subscribe')).toHaveLength(0);
    releaseActivation();
    await vi.waitFor(() => expect(second.sentOfType('subscribe')).toHaveLength(1));
    await vi.waitFor(() => expect(handled).toBe(1));
    expect((w as any).activeJobs).toBeLessThanOrEqual(1);
    c.stopAllWorkers();
  });

  // Single-flight between REST activation and Falcon subscription: configure() during a
  // deferred upgrade must not start a second activation (REST or Falcon) while the first
  // REST activation is still pending, or maxParallelJobs: 1 is exceeded.
  const base = {
    CAMUNDA_REST_ADDRESS: 'http://nano:8080',
    CAMUNDA_AUTH_STRATEGY: 'NONE',
  };
  it('configure() back to rest during a deferred upgrade: no second REST poll until the first settled', async () => {
    const s = await deferredUpgradeScenario();
    s.c.configure({
      config: { ...base, CAMUNDA_WORKER_TRANSPORT: 'rest' } as any,
      fetch: s.fetchMock as any,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(s.activationCalls()).toBe(1);
    s.release();
    await vi.waitFor(() => expect(s.handled()).toBe(1));
    await vi.advanceTimersByTimeAsync(500);
    expect(s.handled()).toBe(1);
    expect((s.w as any).activeJobs).toBeLessThanOrEqual(1);
    s.c.stopAllWorkers();
  });

  it('configure() to a new endpoint during a deferred upgrade: reselected Falcon subscribes only after the REST poll settled', async () => {
    const s = await deferredUpgradeScenario();
    s.c.configure({
      config: {
        ...base,
        CAMUNDA_REST_ADDRESS: 'http://nano2:8080',
        CAMUNDA_WORKER_TRANSPORT: 'auto',
      } as any,
      fetch: s.fetchMock as any,
    });
    const third = await socketAt(2);
    await vi.advanceTimersByTimeAsync(1);
    third.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(s.w.transport).toBe('falcon'));
    await vi.advanceTimersByTimeAsync(100);
    expect(third.sentOfType('subscribe')).toHaveLength(0);
    expect(s.activationCalls()).toBe(1);
    s.release();
    await vi.waitFor(() => expect(third.sentOfType('subscribe')).toHaveLength(1));
    await vi.waitFor(() => expect(s.handled()).toBe(1));
    expect((s.w as any).activeJobs).toBeLessThanOrEqual(1);
    s.c.stopAllWorkers();
  });
});
