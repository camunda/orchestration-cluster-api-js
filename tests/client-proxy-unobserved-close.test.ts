import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { createClientProxy } from '../src/runtime/clientProxy';

/**
 * A handler may fire-and-forget a client call (`void client.publishMessage(...)`). If the
 * per-job port closes before the reply, the call is rejected; without an internal observer
 * that rejection is unhandled and can terminate the worker thread. Every proxied method
 * must be safe to leave unobserved, while awaited calls still see the error.
 */
describe('client proxy calls left pending when the port closes', () => {
  it('does not raise unhandled rejections for unobserved calls, but awaited calls still reject', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { port1, port2 } = new MessageChannel();
      port1.on('message', () => {}); // never replies
      const proxy: any = createClientProxy(port2);
      for (const m of ['publishMessage', 'completeJob', 'failJob', 'createProcessInstance']) {
        void proxy[m]({ x: 1 });
      }
      const awaited = proxy.publishMessage({ y: 1 });
      port1.close();
      await expect(awaited).rejects.toThrow(/channel closed/);
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
