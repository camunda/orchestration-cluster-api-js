import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { probeTopology } from '../src/runtime/falcon/selection';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1094: in `auto` mode a transiently failed /v2/topology probe (network error, timeout,
 * non-2xx) must not pin job workers to REST forever. Only a 2xx answer without
 * `nano.falconPath` is definitive.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const nanoTopology = { brokers: [], nano: { engine: 'nanobpmn', falconPath: '/falcon' } };

type Answer = 'throw' | 503 | 'nano' | 'c8';

function client(answers: Answer[]) {
  let topologyCalls = 0;
  let activations = 0;
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    if (url.endsWith('/v2/topology')) {
      const a = answers[Math.min(topologyCalls, answers.length - 1)];
      topologyCalls++;
      if (a === 'throw')
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      if (a === 503) return new Response('busy', { status: 503 });
      return json(a === 'nano' ? nanoTopology : { brokers: [] });
    }
    if (url.endsWith('/v2/jobs/activation')) {
      activations++;
      await new Promise((r) => setTimeout(r, 20));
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
    random: { next: () => 0.5 },
  } as any);
  return { c, topologyCalls: () => topologyCalls, activations: () => activations };
}

async function socketAt(index: number, stepMs = 100, maxMs = 120_000): Promise<FakeWebSocket> {
  for (let t = 0; t <= maxMs && FakeWebSocket.instances.length <= index; t += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  expect(FakeWebSocket.instances.length).toBeGreaterThan(index);
  return FakeWebSocket.instances[index];
}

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

describe('probeTopology distinguishes transient failures from a definitive answer (#1094)', () => {
  it('classifies thrown fetch, non-2xx, no-nano and nano answers', async () => {
    const thrown = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    expect(await probeTopology('http://h/v2', thrown as any)).toEqual({
      kind: 'failed',
      reason: 'ECONNREFUSED',
    });
    const busy = vi.fn(async () => new Response('x', { status: 503 }));
    expect(await probeTopology('http://h/v2', busy as any)).toEqual({
      kind: 'failed',
      reason: 'HTTP 503',
    });
    const c8 = vi.fn(async () => json({ brokers: [] }));
    expect(await probeTopology('http://h/v2', c8 as any)).toEqual({ kind: 'absent' });
    const nano = vi.fn(async () => json(nanoTopology));
    expect((await probeTopology('http://h/v2', nano as any)).kind).toBe('nano');
  });

  it('a 2xx whose body cannot be read or parsed is a failure, not absence', async () => {
    const truncated = vi.fn(
      async () =>
        new Response('{"brokers": [', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    expect((await probeTopology('http://h/v2', truncated as any)).kind).toBe('failed');
    const dropped = vi.fn(async () => {
      const body = new ReadableStream({
        start(ctl) {
          ctl.error(new TypeError('terminated'));
        },
      });
      return new Response(body, { status: 200 });
    });
    expect((await probeTopology('http://h/v2', dropped as any)).kind).toBe('failed');
  });
});

describe('auto: background topology re-probe (#1094)', () => {
  for (const first of ['throw', 503] as const) {
    it(`first probe ${first === 'throw' ? 'throws' : 'returns 503'}: workers start on REST and move to Falcon`, async () => {
      const { c, topologyCalls, activations } = client([first, first, 'nano']);
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
      await vi.waitFor(() => expect(w.transport).toBe('rest'));
      await vi.waitFor(() => expect(activations()).toBeGreaterThan(0));
      expect(FakeWebSocket.instances).toHaveLength(0);
      const ws = await socketAt(0);
      expect(topologyCalls()).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      expect(w.transport).toBe('falcon');
      c.stopAllWorkers();
    });
  }

  it('a 200 without nano is definitive: no re-probe, no further fetches', async () => {
    const { c, topologyCalls } = client(['c8', 'nano']);
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(topologyCalls()).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(0);
    c.stopAllWorkers();
  });

  for (const [name, change] of [
    [
      'credentials',
      {
        CAMUNDA_AUTH_STRATEGY: 'BASIC',
        CAMUNDA_BASIC_AUTH_USERNAME: 'u',
        CAMUNDA_BASIC_AUTH_PASSWORD: 'p',
      },
    ],
    ['mode auto -> falcon', { CAMUNDA_WORKER_TRANSPORT: 'falcon' }],
  ] as const) {
    it(`reconfiguration (${name}) while workers sit on REST stops the stale re-probe loop`, async () => {
      const { c, topologyCalls } = client(['throw', 'throw', 'nano']);
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
      await vi.waitFor(() => expect(w.transport).toBe('rest'));
      expect(topologyCalls()).toBe(1);
      (c as any).configure({ config: change });
      const before = FakeWebSocket.instances.length;
      const calls = topologyCalls();
      await vi.advanceTimersByTimeAsync(120_000);
      // The stale loop abandons at its next check: no extra probe and no socket from it.
      expect(topologyCalls()).toBe(calls);
      expect(FakeWebSocket.instances).toHaveLength(before);
      c.stopAllWorkers();
    });
  }

  it('shutdown during the re-probe backoff abandons it cleanly', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { c, topologyCalls } = client(['throw', 'nano']);
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    expect(topologyCalls()).toBe(1);
    c.stopAllWorkers();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(topologyCalls()).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });
});
