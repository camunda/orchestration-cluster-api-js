import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  clientProxyListenerCount,
  createClientProxy,
  installClientCallHandler,
} from '../src/runtime/clientProxy';

/**
 * The thread-side client proxy routes replies through one listener per port. A listener
 * per call accumulated on a long-lived port for every call that never got a result, which
 * leaks in a long-running worker.
 */
describe('client proxy reply listeners do not accumulate', () => {
  it('keeps the listener count constant across 1000 dispatches', async () => {
    const { port1, port2 } = new MessageChannel();
    let n = 0;
    installClientCallHandler(port1, { publishMessage: async () => ++n } as any);
    const proxy: any = createClientProxy(port2);
    const baseline = port2.listenerCount('message');
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 1000; i++) calls.push(proxy.publishMessage({ i }));
    // While calls are in flight there is exactly one router listener, not one per call.
    expect(port2.listenerCount('message')).toBe(baseline + 1);
    expect(clientProxyListenerCount(port2)).toBe(1);
    await Promise.all(calls);
    expect(n).toBe(1000);
    expect(port2.listenerCount('message')).toBe(baseline);
    expect(port2.listenerCount('close')).toBe(0);
    expect(clientProxyListenerCount(port2)).toBe(0);
    port1.close();
  });

  it('shares one listener across proxies on the same port', async () => {
    const { port1, port2 } = new MessageChannel();
    installClientCallHandler(port1, { a: async () => 1, b: async () => 2 } as any);
    const p1: any = createClientProxy(port2);
    const p2: any = createClientProxy(port2);
    const baseline = port2.listenerCount('message');
    const both = Promise.all([p1.a(), p2.b()]);
    expect(port2.listenerCount('message')).toBe(baseline + 1);
    expect(await both).toEqual([1, 2]);
    expect(port2.listenerCount('message')).toBe(baseline);
    port1.close();
  });

  it('settles pending calls and releases the listener when the channel closes', async () => {
    const { port1, port2 } = new MessageChannel();
    let entered!: () => void;
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    // The main thread accepts the call but never answers it.
    installClientCallHandler(port1, {
      publishMessage: () => {
        entered();
        return new Promise(() => {});
      },
    } as any);
    const proxy: any = createClientProxy(port2);
    const call = proxy.publishMessage({});
    await call.accepted;
    await reached;
    port1.close();
    await expect(call).rejects.toThrow(/channel closed/);
    expect(port2.listenerCount('message')).toBe(0);
    expect(port2.listenerCount('close')).toBe(0);
    expect(clientProxyListenerCount(port2)).toBe(0);
  });
});
