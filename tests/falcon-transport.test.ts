import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectTimeoutError,
  FalconUnavailableError,
  MalformedFrameError,
  SubmissionTimeoutError,
} from '../src';
import {
  _setWsImporter,
  decodeFrame,
  encodeFrame,
  FalconTransport,
  falconUrl,
  loadWebSocket,
} from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon transport unit tests (issue #843): the frame codec and the typed errors
 * the transport raises for protocol faults, handshake stalls and backpressure.
 */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

function transport(opts: Partial<ConstructorParameters<typeof FalconTransport>[0]> = {}) {
  return new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any, ...opts });
}

async function connected(opts: Partial<ConstructorParameters<typeof FalconTransport>[0]> = {}) {
  const t = transport(opts);
  const p = t.connect();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 1 });
  await p;
  return { t, ws };
}

describe('frame codec', () => {
  it('round-trips a frame', () => {
    const frame = { type: 'jobCredits', jobType: 'x', n: 1 };
    expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });

  it.each([
    ['not json', '{nope'],
    ['an array', '[1,2]'],
    ['a scalar', '42'],
    ['null', 'null'],
    ['an object without type', '{"corr":1}'],
    ['a non-string type', '{"type":3}'],
  ])('drops %s', (_label, data) => {
    expect(decodeFrame(data)).toBeNull();
  });

  it('maps http(s) REST bases to ws(s) URLs', () => {
    expect(falconUrl('http://h:8080/', '/falcon')).toBe('ws://h:8080/falcon');
    expect(falconUrl('https://h', 'falcon')).toBe('wss://h/falcon');
  });
});

describe('MalformedFrameError', () => {
  it('rejects a create whose commandResult has no numeric status', async () => {
    const { t, ws } = await connected();
    const p = t.createInstance({ processDefinitionId: 'p' });
    await vi.waitFor(() => expect(ws.sentOfType('createInstance')).toHaveLength(1));
    const corr = ws.sentOfType('createInstance')[0].corr;
    ws.serverSend({ type: 'commandResult', corr, body: {} });
    await expect(p).rejects.toBeInstanceOf(MalformedFrameError);
    await expect(p).rejects.toMatchObject({ frameType: 'commandResult' });
    t.close();
  });

  it('rejects an awaited create whose instanceCompleted has no processInstanceKey', async () => {
    const { t, ws } = await connected();
    const p = t.createInstance({ processDefinitionId: 'p', awaitCompletion: true });
    await vi.waitFor(() => expect(ws.sentOfType('createInstance')).toHaveLength(1));
    const corr = ws.sentOfType('createInstance')[0].corr;
    ws.serverSend({ type: 'commandResult', corr, status: 200, body: {} });
    ws.serverSend({ type: 'instanceCompleted', corr, processCompleted: true });
    await expect(p).rejects.toMatchObject({
      name: 'MalformedFrameError',
      frameType: 'instanceCompleted',
    });
    t.close();
  });

  it('drops a result frame without a valid corr instead of routing it', async () => {
    const warn = vi.fn();
    const { t, ws } = await connected({ warn });
    ws.serverSend({ type: 'commandResult', status: 200 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing/invalid 'corr'"));
    t.close();
  });
});

describe('ConnectTimeoutError', () => {
  it('rejects connect when no welcome arrives within the handshake deadline', async () => {
    const t = transport({ connectTimeoutMs: 20 });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    await expect(p).rejects.toBeInstanceOf(ConnectTimeoutError);
    await expect(p).rejects.toMatchObject({ timeoutMs: 20 });
    expect(ws.closedWith).toBe(4408);
    t.close();
  });

  it('re-reads a connectTimeoutMs getter on every (re)connect, so a reconfigured timeout applies', async () => {
    let timeoutMs = 60_000;
    const t = transport({ connectTimeoutMs: () => timeoutMs });
    // Changed after construction (e.g. configure() kept this selection): the handshake uses it.
    timeoutMs = 20;
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    await expect(p).rejects.toMatchObject({ timeoutMs: 20 });
    expect(ws.closedWith).toBe(4408);
    t.close();
  });
});

describe('SubmissionTimeoutError', () => {
  it('rejects a create that gets no submission credit within submitTimeoutMs', async () => {
    const { t } = await connected();
    // The welcome granted one credit: the first create takes it, the second waits.
    void t.createInstance({ processDefinitionId: 'p' }).catch(() => {});
    const p = t.createInstance({ processDefinitionId: 'p', submitTimeoutMs: 20 });
    await expect(p).rejects.toBeInstanceOf(SubmissionTimeoutError);
    await expect(p).rejects.toMatchObject({ timeoutMs: 20 });
    t.close();
  });
});

describe('job command acknowledgement', () => {
  it('each job command carries a unique non-zero corr', async () => {
    const { t, ws } = await connected();
    t.completeJob('1')?.catch(() => {});
    t.failJob('2', 1, 'x')?.catch(() => {});
    t.throwError('3', 'E')?.catch(() => {});
    const corrs = ws.sent
      .map((s) => JSON.parse(s))
      .filter((f) => f.jobKey)
      .map((f) => f.corr);
    expect(corrs).toHaveLength(3);
    expect(new Set(corrs).size).toBe(3);
    expect(corrs.every((c) => typeof c === 'number' && c > 0)).toBe(true);
    t.close();
  });

  it('rejects unacknowledged commands when the link drops', async () => {
    const { t, ws } = await connected();
    const ack = t.completeJob('1');
    ws.close();
    await expect(ack).rejects.toThrow(/falcon closed/);
    t.close();
  });

  it('rejects a command with no ack within the timeout', async () => {
    const { t } = await connected();
    await expect(t.completeJob('1', undefined, 20)).rejects.toThrow(/no commandResult/);
    t.close();
  });
});

describe('WebSocket resolution', () => {
  it('uses the global WebSocket when present', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    expect(await loadWebSocket()).toBe(FakeWebSocket);
  });

  it('without a global WebSocket and without "ws", fails with FalconUnavailableError', async () => {
    vi.stubGlobal('WebSocket', undefined);
    _setWsImporter(() => Promise.reject(new Error('Cannot find package "ws"')));
    try {
      const err = await loadWebSocket().then(
        () => undefined,
        (e) => e
      );
      expect(err).toBeInstanceOf(FalconUnavailableError);
      expect(String((err as Error).message)).toMatch(/npm install ws/);
    } finally {
      _setWsImporter();
    }
  });

  it('without a global WebSocket, loads the optional "ws" peer when installed', async () => {
    vi.stubGlobal('WebSocket', undefined);
    _setWsImporter(async () => ({ default: FakeWebSocket }));
    try {
      expect(await loadWebSocket()).toBe(FakeWebSocket);
    } finally {
      _setWsImporter();
    }
  });
});

describe('job subscription', () => {
  it('sends subscribe after welcome and job commands as frames', async () => {
    const t = transport();
    const onJob = vi.fn();
    const sub = t.subscribe({
      jobType: 'pay',
      worker: 'w',
      credits: 4,
      timeoutMs: 1000,
      fetchVariables: null,
      onJob,
    });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await sub;
    expect(ws.sentOfType('subscribe')).toEqual([
      {
        type: 'subscribe',
        jobType: 'pay',
        jobCredits: 4,
        worker: 'w',
        timeout: 1000,
        fetchVariable: null,
      },
    ]);
    ws.serverSend({ type: 'job', job: { jobKey: '1', type: 'pay', processInstanceKey: '2' } });
    ws.serverSend({ type: 'job', job: { type: 'pay' } }); // malformed: dropped
    expect(onJob).toHaveBeenCalledTimes(1);
    const ack = t.completeJob('1', { a: 1 });
    expect(ack).not.toBeNull();
    expect(t.grantCredits('pay', 1)).toBe(true);
    const frame = ws.sentOfType('completeJob')[0];
    expect(frame).toMatchObject({ jobKey: '1', variables: { a: 1 } });
    expect(frame.corr).toBeGreaterThan(0);
    expect(ws.sentOfType('jobCredits')[0]).toEqual({ type: 'jobCredits', jobType: 'pay', n: 1 });
    // The command settles on Nano's correlated commandResult, not on send.
    let settled = false;
    void ack?.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
    await expect(ack).resolves.toMatchObject({ status: 204 });
    t.close();
    expect(t.completeJob('1')).toBeNull();
  });
});
