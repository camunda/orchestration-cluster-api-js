import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function client(transport: string, extra: Record<string, string> = {}) {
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
  });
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

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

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
    for (const mode of ['falcon', 'auto']) {
      FakeWebSocket.reset();
      const { c } = client(mode);
      c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
      const ws = await socketAt(0, 1);
      ws.onerror?.();
      await vi.advanceTimersByTimeAsync(0);
      c.stopAllWorkers();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.instances).toHaveLength(1);
    }
  });
});
