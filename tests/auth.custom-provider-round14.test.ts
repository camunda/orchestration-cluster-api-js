import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

const cfg = {
  CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
} as any;

describe('authProvider: round 14 redaction gaps', () => {
  // Class: numeric redaction must keep the body valid JSON (precision-safe and not).
  for (const secret of ['987654321', '98765432109876543210987']) {
    it(`keeps the body parseable when redacting numeric credential ${secret.length} digits`, async () => {
      const body = `{"title":"boom","status":500,"echo":${secret},"list":[1,${secret}]}`;
      const client: any = createCamundaClient({
        fetch: async () => new Response(body, { status: 500 }),
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Key': secret }) },
      });
      let text = '';
      client._client.interceptors.response.use(async (r: Response) => {
        text = await r.clone().text();
        return r;
      });
      await client._client.get({ url: '/topology' }).catch(() => {});
      expect(text).not.toContain(secret);
      const parsed = JSON.parse(text);
      expect(parsed.title).toBe('boom');
      expect(parsed.status).toBe(500);
      expect(parsed.list[0]).toBe(1);
    });
  }

  // Class: a provider rejection echoing an earlier credential escapes redaction.
  it('redacts a previously returned credential from a provider rejection (direct and SDK)', async () => {
    let n = 0;
    const secret = 'provider-secret-abc123';
    const client: any = createCamundaClient({
      fetch: async () => new Response('{}', { status: 200 }),
      env: {},
      config: cfg,
      authProvider: {
        getAuthHeaders: async () => {
          if (n++ === 0) return { 'X-Key': secret };
          throw new Error(`refresh failed for ${secret}`);
        },
      },
    });
    await client.getAuthHeaders();
    const direct = await client.getAuthHeaders().catch((e: unknown) => e);
    expect(String((direct as Error).message)).not.toContain(secret);
    const viaSdk = await client._client.get({ url: '/topology' }).catch((e: unknown) => e);
    const seen = JSON.stringify(viaSdk, Object.getOwnPropertyNames(viaSdk ?? {})) + String(viaSdk);
    expect(seen).not.toContain(secret);
  });
});
