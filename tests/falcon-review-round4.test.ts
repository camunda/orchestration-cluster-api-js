import { afterEach, describe, expect, it, vi } from 'vitest';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 4). */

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

describe('REST fallbacks stay on the endpoint the socket was opened for', () => {
  it.each([
    ['completeJob', { jobKey: '1', variables: {}, jobLeaseToken: 'L' }],
    ['failJob', { jobKey: '1', retries: 1, errorMessage: 'x', jobLeaseToken: 'L' }],
    ['throwJobError', { jobKey: '1', errorCode: 'E', jobLeaseToken: 'L' }],
  ])('%s is refused after the client endpoint changes', async (op, req) => {
    const { t } = await connected();
    const cfg = { restAddress: 'http://a/v2' };
    const rest: any = {
      getConfig: () => cfg,
      completeJob: vi.fn(async () => 'rest'),
      failJob: vi.fn(async () => 'rest'),
      throwJobError: vi.fn(async () => 'rest'),
    };
    const c: any = falconCommandClient(rest, t);
    await expect(c[op](req)).resolves.toBe('rest');
    cfg.restAddress = 'http://b/v2';
    await expect(c[op](req)).rejects.toMatchObject({
      name: 'FalconJobCommandError',
      operationId: op,
    });
    expect(rest[op]).toHaveBeenCalledTimes(1);
    t.close();
  });
});

describe('a failed subscription write leaves no subscription registered', () => {
  it('removes the subscription when sending throws', async () => {
    const { t, ws } = await connected();
    (ws as any).send = () => {
      throw new Error('write failed');
    };
    const sub = {
      jobType: 'pay',
      worker: 'w',
      credits: 1,
      timeoutMs: 1,
      fetchVariables: null,
      onJob() {},
    };
    await expect(t.subscribe(sub as any)).rejects.toThrow('write failed');
    expect((t as any).subs.has('pay')).toBe(false);
    t.close();
  });
});
