import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectNano, selectWorkerTransport } from '../src/runtime/falcon/selection';
import { encodeFrame, FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon review fixes (PR 844, round 2): each test guards one class of defect.
 */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

async function connected() {
  const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
  const p = t.connect();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 1 });
  await p;
  return { t, ws };
}

function restSpy() {
  return {
    completeJob: vi.fn(async () => 'rest'),
    failJob: vi.fn(async () => 'rest'),
    throwJobError: vi.fn(async () => 'rest'),
  };
}

describe('lease fence is never dropped', () => {
  it.each([
    ['completeJob', 'completeJob', { jobKey: '1', variables: {}, jobLeaseToken: 'L' }],
    ['failJob', 'failJob', { jobKey: '1', retries: 1, errorMessage: 'x', jobLeaseToken: 'L' }],
    ['throwJobError', 'throwError', { jobKey: '1', errorCode: 'E', jobLeaseToken: 'L' }],
  ])('%s with a lease token carries it on the Falcon frame', async (op, frameType, req) => {
    const { t, ws } = await connected();
    const rest = restSpy();
    const c: any = falconCommandClient(rest, t);
    void c[op](req).catch(() => {});
    expect((rest as any)[op]).not.toHaveBeenCalled();
    const frames = ws.sentOfType(frameType);
    expect(frames).toHaveLength(1);
    expect(frames[0].jobLeaseToken).toBe('L');
    t.close();
  });

  it.each([
    ['completeJob', { jobKey: '1', variables: {}, jobLeaseToken: 7 }],
    ['failJob', { jobKey: '1', retries: 1, errorMessage: 'x', jobLeaseToken: 7 }],
    ['throwJobError', { jobKey: '1', errorCode: 'E', jobLeaseToken: 7 }],
  ])('%s with a non-string lease token goes over REST intact', async (op, req) => {
    const { t, ws } = await connected();
    const rest = restSpy();
    const c: any = falconCommandClient(rest, t);
    await c[op](req);
    expect((rest as any)[op]).toHaveBeenCalledWith(req, undefined);
    expect(ws.sent.map((s) => JSON.parse(s)).filter((f) => f.jobKey)).toHaveLength(0);
    t.close();
  });

  it('a null lease token still uses Falcon', async () => {
    const { t, ws } = await connected();
    const c: any = falconCommandClient(restSpy(), t);
    void c.completeJob({ jobKey: '1', jobLeaseToken: null }).catch(() => {});
    expect(ws.sentOfType('completeJob')).toHaveLength(1);
    t.close();
  });
});

describe('Falcon command errors are attributed job-command failures', () => {
  it.each([
    ['completeJob', { jobKey: '7' }, 404, 'not-found'],
    ['failJob', { jobKey: '7', retries: 0 }, 409, 'rejected'],
    ['throwJobError', { jobKey: '7', errorCode: 'E' }, 400, 'rejected'],
  ])('%s rejection carries operationId and jobKey', async (op, req, status, kind) => {
    const { t, ws } = await connected();
    const c: any = falconCommandClient(restSpy(), t);
    const p = c[op](req);
    const frame = ws.sent.map((s) => JSON.parse(s)).find((f) => f.jobKey);
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status });
    const err = await p.catch((e: unknown) => e);
    expect(err.operationId).toBe(op);
    expect(err.jobKey).toBe('7');
    expect(classifyJobCommandFailure(err, '7')).toBe(kind);
    t.close();
  });

  // Issue #916: every 5xx ack except 503 (backpressure, not applied) is outcome-unknown.
  it.each([
    ['completeJob', { jobKey: '7' }, 504],
    ['failJob', { jobKey: '7', retries: 0 }, 504],
    ['throwJobError', { jobKey: '7', errorCode: 'E' }, 504],
    ['completeJob', { jobKey: '7' }, 502],
    ['completeJob', { jobKey: '7' }, 500],
  ])('%s answered %o, status %i, is outcome-unknown and not resent', async (op, req, status) => {
    const { t, ws } = await connected();
    const rest = restSpy();
    const c: any = falconCommandClient(rest, t);
    const p = c[op](req);
    const frame = ws.sent.map((s) => JSON.parse(s)).find((f) => f.jobKey);
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status });
    const err = await p.catch((e: unknown) => e);
    expect(err.outcomeUnknown).toBe(true);
    expect(err.status).toBe(status);
    expect(classifyJobCommandFailure(err, '7')).toBe('unknown');
    expect((rest as any)[op]).not.toHaveBeenCalled();
    expect(ws.sent.map((s) => JSON.parse(s)).filter((f) => f.jobKey)).toHaveLength(1);
    t.close();
  });

  it('an unknown outcome is classified as unknown', async () => {
    const { t, ws } = await connected();
    const c: any = falconCommandClient(restSpy(), t);
    const p = c.completeJob({ jobKey: '7' });
    ws.close();
    expect(classifyJobCommandFailure(await p.catch((e: unknown) => e), '7')).toBe('unknown');
    t.close();
  });
});

describe('frame encoding', () => {
  it('serializes bigint like the REST body serializer (as a string)', () => {
    expect(JSON.parse(encodeFrame({ type: 'completeJob', variables: { id: 123n } }))).toEqual({
      type: 'completeJob',
      variables: { id: '123' },
    });
  });
});

describe('a send that throws leaks no pending acknowledgement', () => {
  it.each(['completeJob', 'createInstance'])('%s', async (op) => {
    const { t, ws } = await connected();
    ws.send = () => {
      throw new Error('write failed');
    };
    const call =
      op === 'completeJob'
        ? () => t.completeJob('1')
        : () => t.createInstance({ processDefinitionId: 'p' });
    await expect(Promise.resolve().then(call)).rejects.toThrow(/write failed/);
    expect((t as any).pending.size).toBe(0);
    t.close();
  });
});

describe('selection', () => {
  it('bounds a stalled topology probe and resolves to no Falcon', async () => {
    const stalled = vi.fn(() => new Promise<Response>(() => {}));
    expect(await detectNano('http://nano/v2', stalled as any, {}, 20)).toBeNull();
  });

  it('bounds a stalled probe body', async () => {
    const res = { ok: true, json: () => new Promise(() => {}) };
    expect(await detectNano('http://nano/v2', (async () => res) as any, {}, 20)).toBeNull();
  });

  it('a client reconfigured to rest never opens Falcon', async () => {
    const client = {
      getConfig: () => ({ restAddress: 'http://nano/v2', falcon: { transport: 'rest' as any } }),
      getAuthHeaders: async () => ({}),
      logger: () => ({ scope: () => ({ warn() {}, info() {} }) }),
    };
    expect((await selectWorkerTransport(client)).kind).toBe('rest');
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('forwards the client clock and random source to the transport', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const clock = { marker: 'clock', now: () => 0 } as any;
    const random = { next: () => 0 } as any;
    const client = {
      getConfig: () => ({ restAddress: 'http://nano/v2', falcon: { transport: 'falcon' as any } }),
      getAuthHeaders: async () => ({}),
      logger: () => ({ scope: () => ({ warn() {}, info() {} }) }),
      clock,
      random,
    };
    const sel = selectWorkerTransport(client);
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    const s = await sel;
    expect(s.kind).toBe('falcon');
    if (s.kind === 'falcon') {
      expect((s.transport as any).clock).toBe(clock);
      expect((s.transport as any).random).toBe(random);
      s.transport.close();
    }
  });
});
