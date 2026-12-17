import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FALCON_LEASE_CAPABILITY } from '../src/runtime/falcon/selection';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Low-level push-subscription API with caller-controlled credits (issue #1015).
 *
 * Every test drives the public surface (`client.openJobStream()` → `subscribe` / `grant` /
 * `revoke`) against an in-memory Falcon socket and asserts on the frames it sends, so the
 * class of defect "the SDK pushes or requests work beyond what the caller granted" is
 * checked across all paths: initial subscribe, grants, revoke, reconnect replay and
 * over-pushes.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const topology = (capabilities: string[] = [FALCON_LEASE_CAPABILITY]) => ({
  brokers: [],
  nano: { engine: 'nanobpmn', version: 'dev', falconPath: '/falcon', capabilities },
});

function client(topo: unknown, config: Record<string, string> = {}) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = typeof input === 'string' ? input : (input as Request).url;
    calls.push(url);
    if (url.endsWith('/v2/topology')) return topo === null ? json({ brokers: [] }) : json(topo);
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://nano:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      ...config,
    } as any,
    fetch: fetchMock as any,
  });
  return { c, calls };
}

async function openStream(topo: unknown = topology()) {
  const { c, calls } = client(topo);
  const pending = c.openJobStream();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 8 });
  const stream = await pending;
  return { c, calls, ws, stream };
}

const job = (type: string, key: string, extra: Record<string, unknown> = {}) => ({
  type: 'job',
  job: { jobKey: key, type, processInstanceKey: '1', ...extra },
});

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('openJobStream availability', () => {
  it('reports unavailable when the server advertises no Falcon endpoint', async () => {
    const { c } = client(null);
    const stream = await c.openJobStream();
    expect(stream.transport).toBe('unavailable');
    expect(stream.reason).toBeTruthy();
    expect(() => stream.subscribe({ type: 'a' })).toThrow(/unavailable/);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("reports unavailable for transport: 'rest' without probing", async () => {
    const { c, calls } = client(topology());
    const stream = await c.openJobStream({ transport: 'rest' });
    expect(stream.transport).toBe('unavailable');
    expect(calls).toHaveLength(0);
  });

  it('opens its own socket even when CAMUNDA_WORKER_TRANSPORT is rest (the default)', async () => {
    const { stream, ws } = await openStream();
    expect(stream.transport).toBe('falcon');
    expect(stream.leaseSupported).toBe(true);
    expect(ws.url).toBe('ws://nano:8080/falcon');
    stream.close();
  });
});

describe('caller-controlled credits', () => {
  it('multiplexes several subscriptions on one socket, each starting at 0 credits', async () => {
    const { stream, ws } = await openStream();
    const a = stream.subscribe({ type: 'a' });
    const b = stream.subscribe({ type: 'b', credits: 2 });
    await Promise.all([a.ready, b.ready]);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const subs = ws.sentOfType('subscribe');
    expect(subs.map((s) => [s.jobType, s.jobCredits])).toEqual([
      ['a', 0],
      ['b', 2],
    ]);
    expect(() => stream.subscribe({ type: 'a' })).toThrow(/already subscribed/);
    stream.close();
  });

  it('never delivers more jobs than granted across a shared budget', async () => {
    const { stream, ws } = await openStream();
    const seen: string[] = [];
    const subs = ['a', 'b', 'c'].map((type) =>
      stream.subscribe({ type, onJob: (j) => seen.push(j.jobKey) })
    );
    await Promise.all(subs.map((s) => s.ready));
    // Global capacity 2: one slot to 'a', one to 'c'.
    subs[0].grant(1);
    subs[2].grant(1);
    expect(ws.sentOfType('jobCredits')).toEqual([
      { type: 'jobCredits', jobType: 'a', n: 1 },
      { type: 'jobCredits', jobType: 'c', n: 1 },
    ]);
    // A misbehaving server pushes to every type, twice.
    for (const t of ['a', 'b', 'c']) {
      ws.serverSend(job(t, `${t}1`));
      ws.serverSend(job(t, `${t}2`));
    }
    expect(seen).toEqual(['a1', 'c1']);
    expect(subs.map((s) => s.credits)).toEqual([0, 0, 0]);
    expect(subs.map((s) => s.delivered)).toEqual([1, 0, 1]);
    stream.close();
  });

  it('revoke withdraws server credits with a 0-credit subscribe, and in-flight pushes still arrive', async () => {
    const { stream, ws } = await openStream();
    const seen: string[] = [];
    const a = stream.subscribe({ type: 'a', onJob: (j) => seen.push(j.jobKey) });
    await a.ready;
    a.grant(3);
    expect(a.revoke()).toBe(3);
    const subs = ws.sentOfType('subscribe');
    expect(subs).toHaveLength(2);
    expect(subs[1]).toMatchObject({ jobType: 'a', jobCredits: 0 });
    // One push the server sent before it saw the revoke: within the earlier grant.
    ws.serverSend(job('a', 'x1'));
    expect(seen).toEqual(['x1']);
    expect(a.credits).toBe(0);
    stream.close();
  });

  it('replays only the outstanding credits after a reconnect', async () => {
    const { stream, ws } = await openStream();
    const a = stream.subscribe({ type: 'a', onJob: () => {} });
    await a.ready;
    a.grant(3);
    ws.serverSend(job('a', 'k1'));
    expect(a.credits).toBe(2);
    ws.onclose?.();
    const ws2 = await FakeWebSocket.next();
    ws2.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
    expect(ws2.sentOfType('subscribe')[0]).toMatchObject({ jobType: 'a', jobCredits: 2 });
    stream.close();
  });

  it('rejects non-positive or fractional grants', async () => {
    const { stream } = await openStream();
    const a = stream.subscribe({ type: 'a' });
    for (const n of [0, -1, 1.5, Number.NaN]) expect(() => a.grant(n)).toThrow(/credits/);
    expect(() => stream.subscribe({ type: 'b', credits: -1 })).toThrow(/credits/);
    stream.close();
  });

  it('iterates pushed jobs and ends the iterator on unsubscribe', async () => {
    const { stream, ws } = await openStream();
    const a = stream.subscribe({ type: 'a', credits: 2 });
    await a.ready;
    ws.serverSend(job('a', 'i1'));
    const it = a[Symbol.asyncIterator]();
    expect((await it.next()).value?.jobKey).toBe('i1');
    const pending = it.next();
    ws.serverSend(job('a', 'i2'));
    expect((await pending).value?.jobKey).toBe('i2');
    const end = it.next();
    a.unsubscribe();
    expect((await end).done).toBe(true);
    // Unsubscribing withdrew the server-side credits without closing the socket.
    expect(ws.sentOfType('subscribe').at(-1)).toMatchObject({ jobType: 'a', jobCredits: 0 });
    expect(ws.closedWith).toBeUndefined();
    stream.close();
    expect(ws.closedWith).toBe(1000);
  });
});

describe('leases and job commands', () => {
  it('subscribes withLease and fences complete() over the socket with the lease token', async () => {
    const { stream, ws, calls } = await openStream();
    const a = stream.subscribe({ type: 'a', withLease: true, credits: 1 });
    await a.ready;
    expect(ws.sentOfType('subscribe')[0]).toMatchObject({ withLease: true });
    ws.serverSend(job('a', '7', { jobLeaseToken: 'tok-7' }));
    const it = a[Symbol.asyncIterator]();
    const j = (await it.next()).value;
    expect(j.jobLeaseToken).toBe('tok-7');
    const done = j.complete({ ok: true });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    const frame = ws.sentOfType('completeJob')[0];
    expect(frame).toMatchObject({ jobKey: '7', jobLeaseToken: 'tok-7', variables: { ok: true } });
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
    await done;
    expect(calls.some((u) => /\/jobs\/7\//.test(u))).toBe(false);
    stream.close();
  });

  it('drops a leased push that arrives without a token', async () => {
    const { stream, ws } = await openStream();
    const seen: string[] = [];
    const a = stream.subscribe({ type: 'a', withLease: true, onJob: (j) => seen.push(j.jobKey) });
    await a.ready;
    a.grant(1);
    ws.serverSend(job('a', '8'));
    expect(seen).toEqual([]);
    expect(a.credits).toBe(0);
    stream.close();
  });

  it('refuses withLease when the server does not advertise lease support', async () => {
    const { stream } = await openStream(topology([]));
    expect(stream.leaseSupported).toBe(false);
    expect(() => stream.subscribe({ type: 'a', withLease: true })).toThrow(/falconLease/);
    stream.close();
  });
});

describe('lifecycle', () => {
  it('stopAllWorkers closes open job streams', async () => {
    const { c, ws, stream } = await openStream();
    const a = stream.subscribe({ type: 'a' });
    await a.ready;
    c.stopAllWorkers();
    expect(ws.closedWith).toBe(1000);
    expect(() => stream.subscribe({ type: 'b' })).toThrow(/closed/);
  });
});
