import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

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

describe('authProvider: large error bodies stay valid JSON after redaction', () => {
  const secret = 'custom-auth-secret-xyz789';
  const problem = {
    type: 'about:blank',
    title: 'Internal Server Error',
    status: 500,
    detail: `failed for ${secret}`,
    instance: '/v2/topology',
  };
  // Class: any body over the redactor input cap — one huge string, many fields, or deep arrays.
  const variants: Record<string, unknown> = {
    'one huge string': { ...problem, trace: 'x'.repeat(300_000) },
    'many fields': {
      ...problem,
      ...Object.fromEntries(Array.from({ length: 8_000 }, (_, i) => [`k${i}`, `v${i}`])),
    },
    'large array': { ...problem, items: Array.from({ length: 15_000 }, (_, i) => i) },
    'many fields, no secret': {
      ...problem,
      detail: 'plain',
      ...Object.fromEntries(Array.from({ length: 8_000 }, (_, i) => [`k${i}`, `v${i}`])),
    },
    'no secret anywhere': { ...problem, detail: 'plain', trace: 'y'.repeat(300_000) },
  };
  for (const [name, obj] of Object.entries(variants)) {
    it(`keeps Problem Details fields and valid JSON (${name})`, async () => {
      const text = await bodySeen(JSON.stringify(obj), secret);
      expect(text).not.toContain(secret);
      const parsed = JSON.parse(text);
      expect(parsed.type).toBe(problem.type);
      expect(parsed.title).toBe(problem.title);
      expect(parsed.status).toBe(500);
      expect(parsed.instance).toBe(problem.instance);
      expect(typeof parsed.detail).toBe('string');
    }, 60_000); // safety net for loaded runners, not a correctness signal
  }
  it('still truncates an unparseable large body as raw text', async () => {
    const text = await bodySeen(`not json ${secret} ${'z'.repeat(300_000)}`, secret);
    expect(text).not.toContain(secret);
    expect(text.length).toBeLessThan(300_000);
  });
  it('redacts an unterminated string of escaped quotes in linear time', async () => {
    // Class: malformed JSON must reach the text fallback without regex backtracking.
    const body = `{"detail":"${secret} ${'\\"'.repeat(200_000)}`;
    const t0 = Date.now();
    const text = await bodySeen(body, secret);
    expect(text).not.toContain(secret);
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 60_000);
});
