import { afterEach, describe, expect, it, vi } from 'vitest';
import { linkStep, makeFalconLink } from '../src/runtime/contractKernel';
import {
  FALCON_LINK_DEFAULTS,
  FalconTransport,
  falconLinkWaitMs,
} from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon reconnect backoff runs on the contract kernel's link supervisor
 * (https://github.com/camunda/orchestration-cluster-api-js/issues/1070): no reconnect sooner
 * than 125 ms (half the 250 ms base) after a lost link, doubling to a 30 s cap, a give-up after
 * 6 failed reconnects and a re-probe every 30 s after that.
 */
describe('falcon reconnect backoff', () => {
  const at = (r: number) => ({ next: () => r });
  const extremes = [0, 1e-9, 0.5, 1 - 1e-12];

  it('uses the Ada falcon.* defaults', () => {
    expect(FALCON_LINK_DEFAULTS).toEqual({
      baseMs: 250,
      capMs: 30_000,
      maxFailures: 6,
      reprobeMs: 30_000,
      minUpMs: 5_000,
    });
  });

  it('draws every wait inside the kernel window', () => {
    for (const r of extremes) {
      const d = falconLinkWaitMs(125, 250, at(r));
      expect(d).toBeGreaterThanOrEqual(125);
      expect(d).toBeLessThanOrEqual(250);
    }
    expect(falconLinkWaitMs(30_000, 30_000, at(0.7))).toBe(30_000);
  });

  it('doubles the backoff to the cap, then gives up and re-probes', () => {
    let l = makeFalconLink(FALCON_LINK_DEFAULTS);
    let now = 0;
    l = linkStep(l, 'probeOk', now).state;
    let out = linkStep(l, 'linkLost', ++now);
    l = out.state;
    const windows: Array<[number, number]> = [[out.output.waitMinMs, out.output.waitMaxMs]];
    for (let i = 0; i < FALCON_LINK_DEFAULTS.maxFailures; i++) {
      now += l.waitMinMs;
      l = linkStep(l, 'tick', now).state;
      expect(l.phase).toBe('reconnecting');
      out = linkStep(l, 'reconnectFailed', ++now);
      l = out.state;
      windows.push([out.output.waitMinMs, out.output.waitMaxMs]);
    }
    expect(windows).toEqual([
      [125, 250],
      [250, 500],
      [500, 1000],
      [1000, 2000],
      [2000, 4000],
      [4000, 8000],
      [30_000, 30_000], // gave up: re-probe window
    ]);
    expect(out.output.logGiveUp).toBe(true);
    expect(l.phase).toBe('restOnly');
    expect(linkStep(l, 'tick', now + 30_000).output.action).toBe('dial');
  });
});

/**
 * Handshake success and link loss reach the kernel in delivery order: a socket that closes right
 * after its `welcome` (before the connect continuation runs) must leave the link down, so the
 * transport redials instead of spinning on a closed socket. Covers the initial connect, a
 * reconnect, and a loss while the reconnect loop is still active.
 */
describe('falcon close right after welcome redials', () => {
  afterEach(() => FakeWebSocket.reset());

  const mk = () =>
    new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      random: { next: () => 0 },
    });

  it('on the initial connection', async () => {
    const t = mk();
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 1 });
    ws.close();
    await p;
    expect((t as any).link.phase).not.toBe('up');
    const ws2 = await FakeWebSocket.next();
    ws2.serverSend({ type: 'welcome', submissionCredits: 1 });
    await vi.waitFor(() => expect(t.isOpen).toBe(true));
    expect((t as any).link.phase).toBe('up');
    t.close();
  });

  it('on a reconnect, while the reconnect loop is active', async () => {
    const t = mk();
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 1 });
    await p;
    ws.close();
    const ws2 = await FakeWebSocket.next();
    ws2.serverSend({ type: 'welcome', submissionCredits: 1 });
    ws2.close();
    const ws3 = await FakeWebSocket.next();
    ws3.serverSend({ type: 'welcome', submissionCredits: 1 });
    await vi.waitFor(() => expect(t.isOpen).toBe(true));
    expect((t as any).link.phase).toBe('up');
    t.close();
  });
});
