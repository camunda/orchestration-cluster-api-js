import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

const cfg = {
  CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
} as any;

describe('authProvider: redacted error body is demand-driven', () => {
  // Class: eager buffering of an unread error body (unbounded growth for streaming errors).
  it('does not read the transport body until the response is read', async () => {
    let pulls = 0;
    const client: any = createCamundaClient({
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(c) {
                pulls++;
                c.enqueue(new TextEncoder().encode('x'));
              },
            },
            { highWaterMark: 0 }
          ),
          { status: 500 }
        ),
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Custom': 'v' }) },
    });
    let res!: Response;
    client._client.interceptors.response.use((r: Response) => {
      res = r;
      return new Response('{}', { status: 500 });
    });
    await client._client.get({ url: '/topology' }).catch(() => {});
    expect(res).toBeDefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(pulls).toBe(0);
    await res.body!.cancel();
  });
});
