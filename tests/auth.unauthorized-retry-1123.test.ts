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

describe('#1123: retry safeguards', () => {
  it('cancels the 401 body when the refresh fails', async () => {
    let cancelled = false;
    const fetch = async () => {
      const body = new ReadableStream({
        pull() {},
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 401 });
    };
    const client: any = createCamundaClient({
      fetch: fetch as any,
      config: {
        CAMUNDA_REST_ADDRESS: 'https://api.test',
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: 'tok',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
    });
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
      if (ctx) throw new Error('refresh failed');
      return h;
    });
    await client.getTopology().catch(() => undefined);
    expect(cancelled).toBe(true);
  });

  it('redacts the rejected credential in a failing refresh error', async () => {
    const { client } = setup(() => 401);
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
      if (ctx) throw new Error('rejected Bearer hook-override-secret-value');
      return { ...h, Authorization: 'Bearer hook-override-secret-value' };
    });
    const err: any = await client.getTopology().catch((e: unknown) => e);
    const text = `${err?.message} ${JSON.stringify(err)} ${String(err?.cause?.message ?? '')}`;
    expect(text).not.toContain('hook-override-secret-value');
  });

  it('never sends the new configuration credentials to the old endpoint', async () => {
    const sent: { url: string; auth: string }[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      sent.push({ url: req.url, auth: req.headers.get('authorization') ?? '' });
      if (sent.length === 1) await gate;
      return new Response('{}', { status: 401 });
    };
    const client: any = createCamundaClient({
      fetch: fetch as any,
      config: {
        CAMUNDA_REST_ADDRESS: 'https://old.test',
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: 'old-token',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
    });
    client.onAuthHeaders((h: Record<string, string>) => h);
    const p = client.getTopology().catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    client.configure({
      fetch: fetch as any,
      config: {
        CAMUNDA_REST_ADDRESS: 'https://new.test',
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: 'new-token',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
    });
    release();
    await p;
    expect(
      sent.filter((s) => new URL(s.url).host === 'old.test' && s.auth.includes('new-token'))
    ).toEqual([]);
  });

  it('runs the caller-signal checks on the retry (a cancelled caller is not re-sent)', async () => {
    let n = 0;
    let p: any;
    const fetch = async () => {
      n++;
      return new Response('{}', { status: 401 });
    };
    const client: any = createCamundaClient({
      fetch: fetch as any,
      config: {
        CAMUNDA_REST_ADDRESS: 'https://api.test',
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: 'tok',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
    });
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
      if (ctx) p.cancel();
      return h;
    });
    p = client.getTopology();
    await p.catch(() => undefined);
    expect(n).toBe(1);
  });
});

describe('#1123: retry scope and failure semantics', () => {
  it('never replaces a caller-supplied Authorization header', async () => {
    const { client, sent } = setup(() => 401);
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) =>
      ctx ? { ...h, Authorization: 'Bearer fresh' } : h
    );
    await client
      .getTopology({ headers: { Authorization: 'Bearer caller' } } as any)
      .catch(() => undefined);
    expect(sent.map((s) => s.auth)).not.toContain('Bearer fresh');
  });

  it('a failing refresh after a create 401 is not an unknown outcome', async () => {
    const { client, sent } = setup(() => 401);
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
      if (ctx) throw new Error('refresh failed');
      return h;
    });
    const err: any = await client
      .createProcessInstance({ processDefinitionId: 'p' } as any)
      .catch((e: unknown) => e);
    expect(sent.length).toBe(1);
    expect(err?.name).not.toBe('OutcomeUnknownSdkError');
    expect(String(err?.constructor?.name)).not.toMatch(/OutcomeUnknown/);
  });

  it('releases the 401 body before the refresh runs', async () => {
    let cancelled = false;
    let cancelledBeforeRefresh: boolean | undefined;
    const fetch = async (input: any) => {
      const req = input as Request;
      if (req.headers.get('authorization') === 'Bearer fresh') {
        return new Response(JSON.stringify({ brokers: [], clusterSize: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = new ReadableStream({
        pull() {},
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 401 });
    };
    const client: any = createCamundaClient({
      fetch: fetch as any,
      config: {
        CAMUNDA_REST_ADDRESS: 'https://api.test',
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: 'tok',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
    });
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
      if (ctx) {
        cancelledBeforeRefresh = cancelled;
        return { ...h, Authorization: 'Bearer fresh' };
      }
      return h;
    });
    await client.getTopology();
    expect(cancelledBeforeRefresh).toBe(true);
  });
});
