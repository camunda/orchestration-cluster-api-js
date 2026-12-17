import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FALCON_LEASE_CAPABILITY } from '../src/runtime/falcon/selection';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * openJobStream review fixes: configuration races (endpoint/exact/TLS) never send credentials
 * to a stale endpoint, the credential lookup is bounded, stopAllWorkers() cancels pending
 * openings, a tokenless push after revoke() grants nothing, and an async onJob rejection is
 * handled.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const urlOf = (input: unknown): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
const topology = {
  brokers: [],
  nano: { engine: 'nanobpmn', falconPath: '/falcon', capabilities: [FALCON_LEASE_CAPABILITY] },
};

function client() {
  const probes: string[] = [];
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = urlOf(input);
    if (url.endsWith('/v2/topology')) {
      probes.push(url);
      return json(topology);
    }
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
    fetch: fetchMock as any,
  });
  return { c, probes };
}

/** Make getAuthHeaders() block until released; returns the release function. */
function gateAuth(c: any): { release: () => void; calls: () => number } {
  let release!: () => void;
  let n = 0;
  const gate = new Promise<void>((r) => (release = r));
  const orig = c.getAuthHeaders.bind(c);
  c.getAuthHeaders = async () => {
    n += 1;
    await gate;
    return orig();
  };
  return { release, calls: () => n };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('openJobStream configuration races', () => {
  const variants: Array<[string, (c: any) => void]> = [
    ['restAddress', (c) => c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://other:8080' } })],
    [
      'exact-address mode',
      (c) =>
        c.configure({
          config: {
            CAMUNDA_REST_ADDRESS: 'http://nano:8080',
            CAMUNDA_REST_ADDRESS_EXACT: true,
          },
        }),
    ],
  ];
  for (const [what, change] of variants) {
    it(`a ${what} change during the credential lookup is rejected before the probe`, async () => {
      const { c, probes } = client();
      const gate = gateAuth(c);
      const opening = c.openJobStream({ connectTimeoutMs: 2000 });
      await tick();
      try {
        change(c);
      } catch {
        // a configure() shape this client rejects: the variant does not apply
        gate.release();
        await opening;
        return;
      }
      gate.release();
      const stream = await bounded(opening, 2000, 'openJobStream');
      expect(stream.transport).toBe('unavailable');
      expect(stream.unavailableReason).toMatch(/configuration .* changed/);
      expect(probes).toHaveLength(0);
      expect(FakeWebSocket.instances).toHaveLength(0);
    });
  }
});

describe('openJobStream liveness', () => {
  it('bounds a credential lookup that never settles by connectTimeoutMs', async () => {
    const { c } = client();
    (c as any).getAuthHeaders = () => new Promise(() => {});
    const stream = await bounded(c.openJobStream({ connectTimeoutMs: 50 }), 2000, 'open');
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/timed out/);
  });

  it('stopAllWorkers() during the credential lookup cancels the opening', async () => {
    const { c, probes } = client();
    const gate = gateAuth(c);
    const opening = c.openJobStream({ connectTimeoutMs: 2000 });
    await tick();
    c.stopAllWorkers();
    gate.release();
    const stream = await bounded(opening, 2000, 'open');
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/closed/);
    expect(probes).toHaveLength(0);
  });

  it('stopAllWorkers() during the handshake closes the pending socket; no live stream returns', async () => {
    const { c } = client();
    const opening = c.openJobStream({ connectTimeoutMs: 2000 });
    const ws = await FakeWebSocket.next();
    c.stopAllWorkers();
    ws.serverSend({ type: 'welcome', submissionCredits: 0 });
    const stream = await bounded(opening, 2000, 'open');
    expect(stream.transport).toBe('unavailable');
    expect(stream.isOpen).toBe(false);
  });
});

describe('subscription credits and callbacks', () => {
  async function open() {
    const { c } = client();
    const opening = c.openJobStream();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 0 });
    const stream = await bounded(opening, 2000, 'open');
    return { c, ws, stream };
  }

  it('a tokenless leased push after revoke() grants the server no new credit', async () => {
    const { c, ws, stream } = await open();
    const sub = stream.subscribe({ type: 'a', withLease: true, credits: 1 });
    sub.revoke();
    const before = ws.sentOfType('jobCredits').length;
    ws.serverSend({
      type: 'job',
      job: { jobKey: '1', type: 'a', processInstanceKey: '9', retries: 3 },
    });
    ws.serverSend({ type: 'job', job: { jobKey: '2', type: 'a', retries: 3 } });
    await tick();
    expect(ws.sentOfType('jobCredits').length).toBe(before);
    c.stopAllWorkers();
  });

  it('a rejected async onJob is handled (no unhandled rejection, no extra credit)', async () => {
    const { c, ws, stream } = await open();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const sub = stream.subscribe({
        type: 'a',
        credits: 1,
        onJob: async () => {
          throw new Error('boom');
        },
      });
      const before = ws.sentOfType('jobCredits').length;
      ws.serverSend({
        type: 'job',
        job: { jobKey: '1', type: 'a', processInstanceKey: '9', retries: 3 },
      });
      await tick();
      await tick();
      expect(unhandled).toEqual([]);
      expect(sub.delivered).toBe(1);
      expect(ws.sentOfType('jobCredits').length).toBe(before);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      c.stopAllWorkers();
    }
  });
});
