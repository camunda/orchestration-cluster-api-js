import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { createRedactor, MIN_REDACT_INPUT } from '../src/runtime/secretRedaction';

const cfg = {
  CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
  CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
} as any;

async function bodySeen(body: string, secret: string): Promise<string> {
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
  return text;
}

describe('authProvider: truncation under a lowered redactor cap is not a secret hit', () => {
  // Class: any secret set whose work budget lowers the effective cap below MIN_REDACT_INPUT.
  const secrets = ['ab'.repeat(4096), 'Q1w2E3r4'.repeat(1024)];
  for (const secret of secrets) {
    it(`keeps a credential-free body intact (secret length ${secret.length})`, async () => {
      expect((createRedactor([secret]) as any).inputCap).toBeLessThan(MIN_REDACT_INPUT);
      const obj = {
        type: 'about:blank',
        title: 'Internal Server Error',
        status: 500,
        detail: 'plain',
        instance: '/v2/topology',
        ...Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`k${i}`, `v${i}`])),
      };
      const parsed = JSON.parse(await bodySeen(JSON.stringify(obj), secret));
      expect(parsed.detail).toBe('plain');
      expect(parsed.k799).toBe('v799');
    }, 60_000); // safety net for loaded runners, not a correctness signal
  }
  it('still redacts a secret in the body', async () => {
    const secret = secrets[0];
    const text = await bodySeen(JSON.stringify({ detail: `x ${secret}`, status: 500 }), secret);
    expect(text).not.toContain(secret);
  }, 60_000);
});
