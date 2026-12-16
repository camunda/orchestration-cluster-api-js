import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

const cfg = {
  CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
} as any;

describe('authProvider: round 13 redaction gaps', () => {
  // Class: a credential echoed in a non-string JSON primitive escapes body redaction.
  for (const [name, body] of [
    ['number', '{"echo":987654321}'],
    ['number in array', '[1,987654321]'],
    ['number beyond double precision', '{"echo":98765432109876543210987}'],
  ] as const) {
    it(`redacts a numeric credential echoed as a JSON ${name}`, async () => {
      const secret = body.match(/9876\d+/)![0];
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
      expect(text).not.toBe('');
      expect(text).not.toContain(secret);
    });
  }

  // Class: provider values looked up outside the interceptor are evicted before their fetch.
  it('keeps a direct lookup redacted after rotation evicts it from the window', async () => {
    let n = 0;
    const client: any = createCamundaClient({
      fetch: async (_i: any, init?: any) => {
        const v = new Headers(init?.headers).get('X-Key');
        throw new Error(`connect failed with ${v}`);
      },
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Key': `rotating-secret-${n++}` }) },
    });
    const probe = await client.getAuthHeaders();
    // Concurrent SDK requests rotate the provider window past the probe's values.
    for (let i = 0; i < 70; i++) await client._client.get({ url: '/topology' }).catch(() => {});
    const err = await client
      ._fetch('http://127.0.0.1:1/v2/topology', { headers: probe })
      .catch((e: unknown) => e);
    expect(String((err as Error).message)).not.toContain('rotating-secret-0');
    // Generous timeout is a safety net for loaded runners (70 SDK requests), not a correctness signal.
  }, 30_000);
});
