import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * #1123: a request authenticated through `onAuthHeaders` that gets a 401 calls the hooks
 * again with `{ reason: 'unauthorized' }` and is retried once with the refreshed headers.
 */
function setup(statusFor: (auth: string, n: number) => number) {
  const sent: { auth: string; body: string }[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const auth = req.headers.get('authorization') ?? '';
    const body = req.body ? await req.text() : '';
    sent.push({ auth, body });
    const status = statusFor(auth, sent.length);
    return new Response(
      JSON.stringify(status === 200 ? { brokers: [], clusterSize: 1 } : { status, title: 'x' }),
      {
        status,
        headers: {
          'content-type': status === 200 ? 'application/json' : 'application/problem+json',
        },
      }
    );
  };
  const client: any = createCamundaClient({
    fetch: fetch as any,
    config: {
      CAMUNDA_REST_ADDRESS: 'https://api.test',
      CAMUNDA_AUTH_STRATEGY: 'BEARER',
      CAMUNDA_BEARER_TOKEN: 'static',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
    } as any,
  });
  return { client, sent };
}

describe('#1123: retry once with refreshed onAuthHeaders headers after a 401', () => {
  it('calls the hook with reason unauthorized and retries once with the new headers', async () => {
    const { client, sent } = setup((auth) => (auth === 'Bearer fresh' ? 200 : 401));
    const contexts: unknown[] = [];
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
      contexts.push(ctx);
      return {
        ...h,
        Authorization: ctx?.reason === 'unauthorized' ? 'Bearer fresh' : 'Bearer old',
      };
    });
    await client.getTopology();
    expect(sent.map((s) => s.auth)).toEqual(['Bearer old', 'Bearer fresh']);
    expect(contexts).toEqual([undefined, { reason: 'unauthorized' }]);
  });

  it('re-sends the request body on the retry', async () => {
    const { client, sent } = setup((auth) => (auth === 'Bearer fresh' ? 200 : 401));
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => ({
      ...h,
      Authorization: ctx ? 'Bearer fresh' : 'Bearer old',
    }));
    await client.createProcessInstance({ processDefinitionId: 'p' } as any).catch(() => undefined);
    expect(sent.length).toBe(2);
    expect(sent[1].body).toBe(sent[0].body);
    expect(sent[1].body).not.toBe('');
  });

  it('retries only once: a second 401 reaches the caller', async () => {
    const { client, sent } = setup(() => 401);
    client.onAuthHeaders((h: Record<string, string>) => h);
    const err = await client.getTopology().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(sent.length).toBe(2);
  });

  it('does not retry without a registered hook', async () => {
    const { client, sent } = setup(() => 401);
    await client.getTopology().catch(() => undefined);
    expect(sent.length).toBe(1);
  });

  it('does not retry on non-401 responses', async () => {
    const { client, sent } = setup(() => 403);
    client.onAuthHeaders((h: Record<string, string>) => h);
    await client.getTopology().catch(() => undefined);
    expect(sent.length).toBe(1);
  });
});
