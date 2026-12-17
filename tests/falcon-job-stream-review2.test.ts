import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { _setJobStreamTransportLoader } from '../src/runtime/falcon/jobStream';
import { FALCON_LEASE_CAPABILITY } from '../src/runtime/falcon/selection';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * openJobStream review fixes (round 2): unsupported tenant scopes and response validation keep
 * the stream unavailable (at open and after configure()), configuration changes during the
 * handshake are rejected, module loading is bounded and cancellable, and failed frame writes
 * never leave a subscription half-registered.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const urlOf = (input: unknown): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
const topology = {
  brokers: [],
  nano: { engine: 'nanobpmn', falconPath: '/falcon', capabilities: [FALCON_LEASE_CAPABILITY] },
};

function client(extra: Record<string, unknown> = {}) {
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
    config: {
      CAMUNDA_REST_ADDRESS: 'http://nano:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      ...extra,
    } as any,
    fetch: fetchMock as any,
  });
  return { c, probes };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

async function open(extra: Record<string, unknown> = {}) {
  const { c } = client(extra);
  const opening = c.openJobStream();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 0 });
  const stream = await bounded(opening, 2000, 'open');
  return { c, ws, stream };
}

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  _setJobStreamTransportLoader();
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('settings Falcon cannot honour keep the stream unavailable', () => {
  const variants: Array<[string, Record<string, unknown>]> = [
    ['a non-default tenant (CAMUNDA_DEFAULT_TENANT_ID)', { CAMUNDA_DEFAULT_TENANT_ID: 'tenant-a' }],
    ['response validation res:strict', { CAMUNDA_SDK_VALIDATION: 'req:none,res:strict' }],
    ['response validation res:fanatical', { CAMUNDA_SDK_VALIDATION: 'req:none,res:fanatical' }],
  ];
  for (const [what, cfg] of variants) {
    it(`${what}: unavailable at open, no probe`, async () => {
      const { c, probes } = client(cfg);
      const stream = await bounded(c.openJobStream(), 2000, 'open');
      expect(stream.transport).toBe('unavailable');
      expect(probes).toHaveLength(0);
    });
  }

  const changes: Array<[string, (c: any) => void]> = [
    [
      'tenant',
      (c) =>
        c.configure({
          config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_DEFAULT_TENANT_ID: 't' },
        }),
    ],
    [
      'validation',
      (c) =>
        c.configure({
          config: {
            CAMUNDA_REST_ADDRESS: 'http://nano:8080',
            CAMUNDA_SDK_VALIDATION: 'req:none,res:strict',
          },
        }),
    ],
  ];
  for (const [what, change] of changes) {
    it(`a ${what} change after opening stops deliveries and new subscriptions`, async () => {
      const { c, ws, stream } = await open();
      const sub = stream.subscribe({ type: 'a', credits: 1 });
      change(c);
      ws.serverSend({
        type: 'job',
        job: { jobKey: '1', type: 'a', processInstanceKey: '9', retries: 3 },
      });
      await tick();
      expect(sub.delivered).toBe(0);
      expect(() => stream.subscribe({ type: 'b' })).toThrow(/unavailable/);
      c.stopAllWorkers();
    });
  }
});

describe('opening races', () => {
  it('an exact-address change during the handshake returns unavailable and closes the socket', async () => {
    const { c } = client();
    const opening = c.openJobStream({ connectTimeoutMs: 2000 });
    const ws = await FakeWebSocket.next();
    c.configure({
      config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_REST_ADDRESS_EXACT: true },
    } as any);
    ws.serverSend({ type: 'welcome', submissionCredits: 0 });
    const stream = await bounded(opening, 2000, 'open');
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/changed/);
  });

  it('a transport import that never settles is bounded by connectTimeoutMs', async () => {
    const { c } = client();
    _setJobStreamTransportLoader(() => new Promise(() => {}));
    const stream = await bounded(c.openJobStream({ connectTimeoutMs: 50 }), 2000, 'open');
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/timed out/);
  });

  it('stopAllWorkers() during a stalled transport import cancels the opening', async () => {
    const { c } = client();
    _setJobStreamTransportLoader(() => new Promise(() => {}));
    const opening = c.openJobStream({ connectTimeoutMs: 60_000 });
    await tick();
    c.stopAllWorkers();
    const stream = await bounded(opening, 2000, 'open');
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/closed/);
  });
});

describe('failed frame writes', () => {
  it('a throwing subscribe write leaves the type free to retry', async () => {
    const { c, ws, stream } = await open();
    const send = ws.send.bind(ws);
    ws.send = () => {
      throw new Error('write failed');
    };
    expect(() => stream.subscribe({ type: 'a' })).toThrow();
    ws.send = send;
    expect(() => stream.subscribe({ type: 'a' })).not.toThrow();
    c.stopAllWorkers();
  });

  it('a throwing grant write rolls back the outstanding credits', async () => {
    const { c, ws, stream } = await open();
    const sub = stream.subscribe({ type: 'a', credits: 2 } as any);
    const before = sub.credits;
    ws.send = () => {
      throw new Error('write failed');
    };
    expect(() => sub.grant(3)).toThrow();
    // A failed grant must not be replayed on reconnect (it could exceed shared capacity).
    expect(sub.credits).toBe(before);
    c.stopAllWorkers();
  });

  it('a throwing credit-return write for a tokenless leased push is logged, not thrown', async () => {
    const { c, ws, stream } = await open();
    const sub = stream.subscribe({ type: 'a', withLease: true, credits: 1 } as any);
    const before = sub.credits;
    ws.send = () => {
      throw new Error('write failed');
    };
    // The socket's message handler rethrows callback errors: a throw here would be uncaught.
    expect(() =>
      ws.serverSend({ type: 'job', job: { jobKey: '1', type: 'a', processInstanceKey: '9' } })
    ).not.toThrow();
    // The outstanding credit is kept so the reconnect replays it.
    expect(sub.credits).toBe(before);
    c.stopAllWorkers();
  });

  it('a throwing revoke write during unsubscribe still ends the subscription and iterator', async () => {
    const { c, ws, stream } = await open();
    const sub = stream.subscribe({ type: 'a' });
    const it = sub[Symbol.asyncIterator]();
    const pending = it.next();
    ws.send = () => {
      throw new Error('write failed');
    };
    expect(() => sub.unsubscribe()).toThrow();
    expect(sub.closed).toBe(true);
    await expect(bounded(pending, 2000, 'next')).resolves.toMatchObject({ done: true });
    c.stopAllWorkers();
  });
});
