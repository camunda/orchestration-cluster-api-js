import { afterEach, describe, expect, it } from 'vitest';
import {
  FalconTransport,
  HEARTBEAT_MAX_MS,
  HEARTBEAT_MIN_MS,
} from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * The heartbeat interval comes from the server's welcome frame. Whatever the server sends,
 * the timer the client schedules must stay within fixed bounds, so a hostile or broken
 * server cannot make the client spin (tiny interval) or hold a timer for an absurd period.
 */
afterEach(() => FakeWebSocket.reset());

describe('server-supplied heartbeat interval is bounded', () => {
  it.each([
    [1, HEARTBEAT_MIN_MS],
    [0.5, HEARTBEAT_MIN_MS],
    [Number.MAX_SAFE_INTEGER, HEARTBEAT_MAX_MS],
    [1e300, HEARTBEAT_MAX_MS],
    [15_000, 15_000],
  ])('heartbeatMs=%s sleeps %s', async (hb, expected) => {
    const sleeps: number[] = [];
    const clock = {
      now: () => 0,
      sleep: (ms: number, signal?: AbortSignal) => {
        sleeps.push(ms);
        return new Promise<void>((_r, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason))
        );
      },
      deadline: () => ({ signal: new AbortController().signal, dispose: () => {} }),
    };
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      clock,
    });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: hb });
    await p;
    expect(sleeps).toEqual([expected]);
    t.close();
  });

  it.each([['abc'], [-5], [null]])('heartbeatMs=%s disables heartbeat', async (hb) => {
    const sleeps: number[] = [];
    const clock = {
      now: () => 0,
      sleep: (ms: number) => {
        sleeps.push(ms);
        return new Promise<void>(() => {});
      },
      deadline: () => ({ signal: new AbortController().signal, dispose: () => {} }),
    };
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      clock,
    });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.onmessage?.({ data: JSON.stringify({ type: 'welcome', heartbeatMs: hb }) });
    await p;
    expect(sleeps).toEqual([]);
    t.close();
  });
});
