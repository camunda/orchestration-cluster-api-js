import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

const cfg = {
  CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
} as any;

describe('authProvider: abandoning a redacted error body', () => {
  // Class: the replacement body cannot cancel the original once its read is in flight.
  // Abandoning before or during the read must cancel the transport stream.
  for (const when of ['before read', 'during read'] as const) {
    it(`cancels the transport body when abandoned ${when}`, async () => {
      let cancelled: unknown = 'not-cancelled';
      const client: any = createCamundaClient({
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"partial":'));
              },
              cancel(reason) {
                cancelled = reason;
              },
            }),
            { status: 500 }
          ),
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': 'tok-r11' }) },
      });
      let res!: Response;
      client._client.interceptors.response.use((r: Response) => {
        res = r;
        return new Response('{}', { status: 500 });
      });
      await client._client.get({ url: '/topology' }).catch(() => {});
      expect(res).toBeDefined();
      const reader = res.body!.getReader();
      if (when === 'during read') {
        void reader.read().catch(() => {});
        await new Promise((r) => setTimeout(r, 10));
      }
      await reader.cancel('abandon');
      await new Promise((r) => setTimeout(r, 10));
      expect(cancelled).toBe('abandon');
    });
  }
});
