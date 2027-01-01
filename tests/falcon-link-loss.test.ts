import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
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

describe('link loss through the real REST retry executor', () => {
  const run = async (op: string, req: Record<string, unknown>, status = 204) => {
    const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
    open.push(t);
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await p;
    const fetch = vi.fn(async () => new Response(null, { status }));
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_RETRY_UNKNOWN_OUTCOME: 'true',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 3,
        CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
        CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
      } as any,
      fetch: fetch as any,
    });
    const before = ws.sent.length;
    const result = (falconCommandClient(client, t) as any)[op](req).then(
      () => 'resolved',
      (e: unknown) => e
    );
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));
    ws.close();
    return { outcome: await result, fetch };
  };

  it.each([
    ['completeJob', { jobKey: '1', variables: {} }],
    ['completeJob', { jobKey: '1', variables: {}, jobLeaseToken: 'L' }],
    ['failJob', { jobKey: '1', retries: 1, jobLeaseToken: 'L' }],
  ])('%s %o is re-sent over REST', async (op, req) => {
    const { outcome, fetch } = await run(op, req);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('resolved');
  });

  it('a 404 to the resend means the first send landed', async () => {
    const { outcome } = await run('completeJob', { jobKey: '1', variables: {} }, 404);
    expect(outcome).toBe('resolved');
  });

  it('an unfenced failJob stays under the lease rule: not re-sent, outcome unknown', async () => {
    const { outcome, fetch } = await run('failJob', { jobKey: '1', retries: 1 });
    expect(fetch).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ outcomeUnknown: true });
  });
});

describe("a REST resend that fails keeps the first send's unknown outcome", () => {
  it.each([
    ['completeJob', { jobKey: '1', variables: {} }],
    ['failJob', { jobKey: '1', retries: 1 }],
  ])('%s: the endpoint changed while the command was pending', async (op, req) => {
    const { ws, rest, client } = await setup(true);
    const before = ws.sent.length;
    const result = client[op](req).catch((e: unknown) => e);
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));
    rest.getConfig = () => ({ restAddress: 'http://other', retryUnknownOutcome: true });
    ws.close();
    const err = await result;
    expect(err).toMatchObject({ outcomeUnknown: true, operationId: op, jobKey: '1' });
    expect(err.message).toMatch(/endpoint changed/);
    expect(rest[op]).not.toHaveBeenCalled();
  });

  it.each(['rejects', 'throws'])('the REST call %s before sending', async (how) => {
    const { ws, rest, client } = await setup(true);
    const cause = new Error('invalid request');
    rest.completeJob = vi.fn(() => {
      if (how === 'throws') throw cause;
      return Promise.reject(cause);
    });
    const before = ws.sent.length;
    const result = client.completeJob({ jobKey: '1', variables: {} }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));
    ws.close();
    expect(await result).toMatchObject({ outcomeUnknown: true, cause });
  });
});

describe('frame mapping', () => {
  // Required fields are checked whether or not anything still waits for the frame.
  it.each([
    ['commandResult without a status', { type: 'commandResult', corr: 999 }],
    ['instanceCompleted without a key', { type: 'instanceCompleted', corr: 999 }],
    ['submissionCredits without a count', { type: 'submissionCredits' }],
    ['submissionCredits with a bad count', { type: 'submissionCredits', n: 'x' }],
    ['submissionCredits with a fractional count', { type: 'submissionCredits', n: 1.5 }],
    ['submissionCredits with a negative count', { type: 'submissionCredits', n: -1 }],
    ['submissionCredits with a numeric string', { type: 'submissionCredits', n: '5' }],
    ['submissionCredits with a boolean count', { type: 'submissionCredits', n: true }],
    ['submissionCredits with an array count', { type: 'submissionCredits', n: [] }],
  ])('%s closes the link and fails what is pending', async (_label, frame) => {
    const { ws, client } = await setup(false);
    const before = ws.sent.length;
    const pending = client.completeJob({ jobKey: '1', variables: {} }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(ws.sent.length).toBeGreaterThan(before));
    const closed = vi.spyOn(ws, 'close');
    ws.serverSend(frame);
    expect(closed).toHaveBeenCalled();
    expect(await pending).toMatchObject({ outcomeUnknown: true });
  });

  it('submissionCredits with a count of 0 keeps the link open', async () => {
    const { t, ws } = await setup(false);
    const closed = vi.spyOn(ws, 'close');
    ws.serverSend({ type: 'submissionCredits', n: 0 });
    expect(closed).not.toHaveBeenCalled();
    expect(t.isOpen).toBe(true);
  });

  it.each(['x', 1.5, -1, '5'])(
    'a welcome with submissionCredits %j closes the socket and rejects connect()',
    async (submissionCredits) => {
      const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
      open.push(t);
      const outcome = t.connect().then(
        () => 'connected',
        (e: unknown) => e
      );
      const ws = await FakeWebSocket.next();
      const closed = vi.spyOn(ws, 'close');
      ws.serverSend({ type: 'welcome', submissionCredits });
      expect(closed).toHaveBeenCalled();
      expect(t.isOpen).toBe(false);
      expect(await outcome).toBeInstanceOf(Error);
    }
  );

  it.each([{ type: 'welcome' }, { type: 'welcome', submissionCredits: null }])(
    'a welcome without submissionCredits still connects: %o',
    async (welcome) => {
      const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
      open.push(t);
      const connected = t.connect();
      const ws = await FakeWebSocket.next();
      ws.serverSend(welcome);
      await connected;
      expect(t.isOpen).toBe(true);
    }
  );

  it.each([
    { type: 'commandResult', corr: 999, status: 204 },
    { type: 'instanceCompleted', corr: 999, processInstanceKey: '5' },
  ])('a complete late frame is ignored: %o', async (frame) => {
    const { ws } = await setup(false);
    const closed = vi.spyOn(ws, 'close');
    ws.serverSend(frame);
    expect(closed).not.toHaveBeenCalled();
  });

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
