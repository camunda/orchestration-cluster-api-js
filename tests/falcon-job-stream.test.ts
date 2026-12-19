import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient, FalconUnavailableError } from '../src';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * Low-level Falcon job stream with caller-controlled credits (issue #1015): one socket, several
 * subscriptions, credits owned by the caller, revoke, commands over the socket fenced by the
 * lease token, and an availability indicator for a server without Falcon.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const urlOf = (input: unknown): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;

function client(topology: unknown) {
  const rest: string[] = [];
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = urlOf(input);
    if (url.endsWith('/v2/topology')) return json(topology);
    rest.push(url);
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
    fetch: fetchMock as any,
  });
  return { c, rest };
}

const nanoTopology = () => ({
  brokers: [],
  nano: { engine: 'nanobpmn', falconPath: '/falcon' },
});

/** Open a stream against the fake socket and complete the handshake. */
async function open(topology: unknown = nanoTopology()) {
  const { c, rest } = client(topology);
  const opening = c.openJobStream();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 0 });
  const stream = await bounded(opening, 2000, 'openJobStream');
  return { c, rest, ws, stream };
}

let seq = 0;
/** Wait for the next frame of `type` sent after `from` frames. */
async function nextFrame(ws: FakeWebSocket, type: string, from: number): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const f = ws.sent
      .slice(from)
      .map((x) => JSON.parse(x))
      .find((x) => x.type === type);
    if (f) return f;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no '${type}' frame sent`);
}

const push = (ws: FakeWebSocket, type: string, extra: Record<string, unknown> = {}) => {
  seq += 1;
  ws.serverSend({
    type: 'job',
    job: { jobKey: `${seq}`, type, processInstanceKey: '9', retries: 3, ...extra },
  });
};

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('openJobStream', () => {
  it('reports unavailable (never rejects) when the server advertises no Falcon endpoint', async () => {
    const { c } = client({ brokers: [] });
    const stream = await c.openJobStream();
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/no Falcon endpoint/);
    expect(stream.isOpen).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(() => stream.subscribe({ type: 'a' })).toThrow(FalconUnavailableError);
  });

  it('reports unavailable when the Falcon connection fails', async () => {
    const { c } = client(nanoTopology());
    const opening = c.openJobStream({ connectTimeoutMs: 50 });
    await FakeWebSocket.next(); // never sends welcome
    const stream = await bounded(opening, 2000, 'openJobStream');
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toMatch(/connection failed/);
  });

  it('multiplexes several subscriptions on one socket, each starting with 0 credits by default', async () => {
    const { ws, stream, c } = await open();
    expect(stream.transport).toBe('falcon');
    expect(stream.leaseSupported).toBe(true);
    const a = stream.subscribe({ type: 'a' });
    const b = stream.subscribe({ type: 'b', credits: 2, timeout: 1000, worker: 'w' });
    expect(FakeWebSocket.instances).toHaveLength(1);
    const subs = ws.sentOfType('subscribe');
    expect(subs.map((s) => [s.jobType, s.jobCredits])).toEqual([
      ['a', 0],
      ['b', 2],
    ]);
    expect(subs[1]).toMatchObject({ timeout: 1000, worker: 'w' });
    expect(a.credits).toBe(0);
    expect(b.credits).toBe(2);
    expect(() => stream.subscribe({ type: 'a' })).toThrow(/already subscribed/);
    c.stopAllWorkers();
  });

  it('a caller-granted shared budget is never exceeded across subscriptions', async () => {
    const { ws, stream, c } = await open();
    const types = ['a', 'b', 'c'];
    const delivered: string[] = [];
    const subs = types.map((type) =>
      stream.subscribe({ type, onJob: (job) => delivered.push(job.type) })
    );
    // Global capacity 2: grant one slot to 'a' and one to 'c'.
    subs[0].grant(1);
    subs[2].grant(1);
    expect(ws.sentOfType('jobCredits')).toEqual([
      { type: 'jobCredits', jobType: 'a', n: 1 },
      { type: 'jobCredits', jobType: 'c', n: 1 },
    ]);
    // A misbehaving server pushes to every type, several times.
    for (let i = 0; i < 3; i++) for (const t of types) push(ws, t);
    expect(delivered.sort()).toEqual(['a', 'c']);
    expect(subs.map((s) => s.credits)).toEqual([0, 0, 0]);
    expect(subs.map((s) => s.delivered)).toEqual([1, 0, 1]);
    c.stopAllWorkers();
  });

  it('revoke resets the server-side credits to 0 and stops deliveries; the socket stays open', async () => {
    const { ws, stream, c } = await open();
    const delivered: string[] = [];
    const a = stream.subscribe({ type: 'a', onJob: (j) => delivered.push(j.jobKey) });
    a.grant(3);
    push(ws, 'a');
    expect(a.credits).toBe(2);
    a.revoke();
    expect(a.credits).toBe(0);
    const last = ws.sentOfType('subscribe').at(-1);
    expect(last).toMatchObject({ jobType: 'a', jobCredits: 0 });
    // Dispatched before the server saw the revoke: not delivered.
    push(ws, 'a');
    expect(delivered).toHaveLength(1);
    expect(ws.closedWith).toBeUndefined();
    expect(stream.isOpen).toBe(true);
    // A later grant resumes.
    a.grant(1);
    push(ws, 'a');
    expect(delivered).toHaveLength(2);
    c.stopAllWorkers();
    expect(ws.closedWith).toBeDefined();
  });

  it('a reconnect replays each subscription with exactly its outstanding credits', async () => {
    const { ws, stream, c } = await open();
    const a = stream.subscribe({ type: 'a' });
    const b = stream.subscribe({ type: 'b' });
    a.grant(2);
    b.grant(1);
    b.revoke();
    ws.close();
    const ws2 = await FakeWebSocket.next();
    ws2.serverSend({ type: 'welcome', submissionCredits: 0 });
    expect(ws2.sentOfType('subscribe').map((s) => [s.jobType, s.jobCredits])).toEqual([
      ['a', 2],
      ['b', 0],
    ]);
    c.stopAllWorkers();
  });

  it('delivers through the async iterator, which ends on unsubscribe', async () => {
    const { ws, stream, c } = await open();
    const a = stream.subscribe({ type: 'a', credits: 2 });
    push(ws, 'a', { variables: { x: 1 } });
    const it = a[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.value.variables).toEqual({ x: 1 });
    const pending = it.next();
    a.unsubscribe();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(a.closed).toBe(true);
    // The type can be subscribed again.
    expect(() => stream.subscribe({ type: 'a' })).not.toThrow();
    c.stopAllWorkers();
  });

  it('rejects invalid credit counts', async () => {
    const { stream, c } = await open();
    const a = stream.subscribe({ type: 'a' });
    expect(() => a.grant(-1)).toThrow(RangeError);
    expect(() => a.grant(1.5)).toThrow(RangeError);
    expect(() => stream.subscribe({ type: 'b', credits: -2 })).toThrow(RangeError);
    c.stopAllWorkers();
  });

  it('job commands go over the socket, fenced by the lease token', async () => {
    const { ws, stream, c, rest } = await open();
    const jobs: any[] = [];
    const a = stream.subscribe({ type: 'a', withLease: true, onJob: (j) => jobs.push(j) });
    expect(ws.sentOfType('subscribe').at(-1)).toMatchObject({ withLease: true });
    a.grant(3);
    push(ws, 'a', { jobLeaseToken: 't1' });
    push(ws, 'a', { jobLeaseToken: 't2' });
    push(ws, 'a', { jobLeaseToken: 't3' });
    expect(jobs.map((j) => j.jobLeaseToken)).toEqual(['t1', 't2', 't3']);
    const settle = async (type: string, run: () => Promise<unknown>) => {
      const from = ws.sent.length;
      const p = run();
      const frame = await nextFrame(ws, type, from);
      ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
      await bounded(p, 2000, type);
      return frame;
    };
    const completed = await settle('completeJob', () => jobs[0].complete({ ok: true }));
    const failed = await settle('failJob', () => jobs[1].fail({ errorMessage: 'x', retries: 1 }));
    const errored = await settle('throwError', () =>
      jobs[2].error({ errorCode: 'E', errorMessage: 'm' })
    );
    expect(completed).toMatchObject({
      type: 'completeJob',
      jobKey: jobs[0].jobKey,
      jobLeaseToken: 't1',
    });
    expect(failed).toMatchObject({ type: 'failJob', jobKey: jobs[1].jobKey, jobLeaseToken: 't2' });
    expect(errored).toMatchObject({
      type: 'throwError',
      jobKey: jobs[2].jobKey,
      jobLeaseToken: 't3',
    });
    expect(rest).toEqual([]);
    c.stopAllWorkers();
  });

  it('a 429 on the socket resends the command over REST', async () => {
    const { ws, stream, c, rest } = await open();
    const jobs: any[] = [];
    stream.subscribe({ type: 'a', credits: 1, onJob: (j) => jobs.push(j) });
    push(ws, 'a');
    const from = ws.sent.length;
    const p = jobs[0].complete({});
    const frame = await nextFrame(ws, 'completeJob', from);
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 429 });
    await bounded(p, 2000, 'complete');
    expect(rest.some((u) => /\/v2\/jobs\/[^/]+\/completion$/.test(u))).toBe(true);
    c.stopAllWorkers();
  });

  it('a leased subscription never delivers a job without a token, and returns its credit', async () => {
    const { ws, stream, c } = await open();
    const jobs: any[] = [];
    const a = stream.subscribe({
      type: 'a',
      withLease: true,
      credits: 1,
      onJob: (j) => jobs.push(j),
    });
    push(ws, 'a');
    expect(jobs).toHaveLength(0);
    expect(a.credits).toBe(1);
    expect(ws.sentOfType('jobCredits').at(-1)).toEqual({ type: 'jobCredits', jobType: 'a', n: 1 });
    c.stopAllWorkers();
  });

  it('leaseSupported is true whenever the server advertises nano.falconPath (no capabilities)', async () => {
    const { stream, c } = await open(nanoTopology());
    expect(stream.leaseSupported).toBe(true);
    expect(() => stream.subscribe({ type: 'a', withLease: true })).not.toThrow();
    c.stopAllWorkers();
  });
});

describe('openJobStream tenant scope (issue #1090)', () => {
  const tenants = (f: any) => ({ tenantIds: f.tenantIds, tenantFilter: f.tenantFilter });
  it('sends tenantIds / tenantFilter on subscribe and replays them on reconnect', async () => {
    const { ws, stream, c } = await open();
    stream.subscribe({ type: 'a', tenantIds: ['t1', 't2'] });
    stream.subscribe({ type: 'b', tenantFilter: 'ASSIGNED' });
    stream.subscribe({ type: 'c' });
    const expected = [
      { tenantIds: ['t1', 't2'], tenantFilter: undefined },
      { tenantIds: undefined, tenantFilter: 'ASSIGNED' },
      { tenantIds: ['<default>'], tenantFilter: undefined },
    ];
    expect(ws.sentOfType('subscribe').map(tenants)).toEqual(expected);
    ws.close();
    const ws2 = await FakeWebSocket.next();
    ws2.serverSend({ type: 'welcome', submissionCredits: 0 });
    expect(ws2.sentOfType('subscribe').map(tenants)).toEqual(expected);
    c.stopAllWorkers();
  });
});

describe('openJobStream: configure() changing the tenant scope (PR review round 2)', () => {
  const tenants = (f: any) => ({ tenantIds: f.tenantIds, tenantFilter: f.tenantFilter });
  it('re-subscribes a live subscription with its outstanding credits on a healthy link', async () => {
    const { ws, stream, c } = await open();
    const sub = stream.subscribe({ type: 'a', credits: 3 });
    const pinned = stream.subscribe({ type: 'p', tenantIds: ['t1'] });
    expect(ws.sentOfType('subscribe')).toHaveLength(2);
    c.configure({ config: { CAMUNDA_DEFAULT_TENANT_ID: 't9' } } as any);
    // Only the subscription whose resolved scope changed is re-sent, with its credits.
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(3));
    const re = ws.sentOfType('subscribe')[2] as any;
    expect(re.jobType).toBe('a');
    expect(re.jobCredits).toBe(3);
    expect(tenants(re)).toEqual({ tenantIds: ['t9'], tenantFilter: undefined });
    expect(sub.credits).toBe(3);
    expect(pinned.credits).toBe(0);
    c.stopAllWorkers();
  });

  it('never delivers a job dispatched for the old tenant scope', async () => {
    const { ws, stream, c } = await open();
    const got: any[] = [];
    const sub = stream.subscribe({ type: 'a', credits: 2, onJob: (j: any) => got.push(j) });
    c.configure({ config: { CAMUNDA_DEFAULT_TENANT_ID: 't9' } } as any);
    push(ws, 'a', { tenantId: '<default>' });
    push(ws, 'a', { tenantId: 't9' });
    await vi.waitFor(() => expect(got).toHaveLength(1));
    expect(got[0].tenantId).toBe('t9');
    expect(sub.delivered).toBe(1);
    expect(sub.credits).toBe(1);
    c.stopAllWorkers();
  });

  it('never yields a queued job from the old tenant scope through the iterator', async () => {
    const { ws, stream, c } = await open();
    const sub = stream.subscribe({ type: 'a', credits: 2 });
    push(ws, 'a', { tenantId: '<default>' });
    await vi.waitFor(() => expect(sub.delivered).toBe(1));
    const grantsBefore = ws.sentOfType('jobCredits').length;
    c.configure({ config: { CAMUNDA_DEFAULT_TENANT_ID: 't9' } } as any);
    push(ws, 'a', { tenantId: 't9' });
    const it = sub[Symbol.asyncIterator]();
    const r: any = await it.next();
    expect(r.value.tenantId).toBe('t9');
    // The dropped job's credit is returned to the caller's budget and the server.
    expect(sub.delivered).toBe(1);
    expect(sub.credits).toBe(1);
    expect(ws.sentOfType('jobCredits').length).toBe(grantsBefore + 1);
    c.stopAllWorkers();
  });
});
