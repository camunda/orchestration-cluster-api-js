import { afterEach, describe, expect, it, vi } from 'vitest';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Kernel `falcon_link` rows driven through the transport: frame mapping and link loss. */

const open: FalconTransport[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  FakeWebSocket.reset();
});

async function setup(retryUnknownOutcome: boolean) {
  const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
  open.push(t);
  const p = t.connect();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome' });
  await p;
  const rest: any = {
    getConfig: () => ({ restAddress: 'http://nano', retryUnknownOutcome }),
    completeJob: vi.fn(async () => 'rest'),
    failJob: vi.fn(async () => 'rest'),
    throwJobError: vi.fn(async () => 'rest'),
  };
  return { t, ws, rest, client: falconCommandClient(rest, t) as any };
}

const COMMANDS: Array<[string, Record<string, unknown>, boolean]> = [
  ['completeJob', { jobKey: '1', variables: {} }, true],
  ['failJob', { jobKey: '1', retries: 1 }, true],
  ['throwJobError', { jobKey: '1', errorCode: 'E' }, false],
];

describe('a command in flight when the link drops', () => {
  it.each(COMMANDS)('%s: outcome unknown, not re-sent by default', async (op, req) => {
    const { ws, rest, client } = await setup(false);
    const before = ws.sent.length;
    const result = client[op](req).then(
      () => undefined,
      (e: unknown) => e
    );
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));
    ws.close();
    expect(await result).toMatchObject({ outcomeUnknown: true });
    expect(rest[op]).not.toHaveBeenCalled();
  });

  it.each(COMMANDS)(
    '%s: with retryUnknownOutcome, re-sent only when safe',
    async (op, req, safe) => {
      const { ws, rest, client } = await setup(true);
      const before = ws.sent.length;
      const result = client[op](req).catch((e: unknown) => e);
      await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));
      ws.close();
      const outcome = await result;
      expect(rest[op]).toHaveBeenCalledTimes(safe ? 1 : 0);
      if (!safe) expect(outcome).toMatchObject({ outcomeUnknown: true });
    }
  );
});

describe('frame mapping', () => {
  it.each([
    ['undecodable data', '{nope'],
    ['a job without a jobKey', JSON.stringify({ type: 'job', job: { type: 'pay' } })],
  ])('%s closes the socket', async (_label, data) => {
    const { ws } = await setup(false);
    const closed = vi.spyOn(ws, 'close');
    (ws as any).onmessage({ data });
    expect(closed).toHaveBeenCalled();
  });

  it('a well-formed frame of an unknown type is ignored', async () => {
    const { ws } = await setup(false);
    const closed = vi.spyOn(ws, 'close');
    ws.serverSend({ type: 'fromTheFuture' });
    expect(closed).not.toHaveBeenCalled();
  });
});
