import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

describe('bring-your-own authProvider', () => {
  function capture() {
    const seen: Headers[] = [];
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seen.push(new Headers(req.headers));
      return new Response(
        JSON.stringify({
          brokers: [],
          clusterSize: 1,
          partitionsCount: 1,
          replicationFactor: 1,
          gatewayVersion: '8.9.0',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    };
    return { seen, fetch };
  }

  it('calls the provider per request and applies all returned headers', async () => {
    const { seen, fetch } = capture();
    let n = 0;
    const client = createCamundaClient({
      fetch,
      config: {
        CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
      } as any,
      authProvider: {
        async getAuthHeaders() {
          n++;
          return { Authorization: `Custom t${n}`, 'X-Signature': `s${n}` };
        },
      },
    });
    await client.getTopology();
    await client.getTopology();
    expect(n).toBe(2);
    expect(seen.map((h) => h.get('authorization'))).toEqual(['Custom t1', 'Custom t2']);
    expect(seen[1].get('x-signature')).toBe('s2');
    expect(await client.getAuthHeaders()).toEqual({
      Authorization: 'Custom t3',
      'X-Signature': 's3',
    });
  });

  it('is kept across configure() and overrides the configured strategy', async () => {
    const { seen, fetch } = capture();
    const client = createCamundaClient({
      fetch,
      config: { CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2' } as any,
      authProvider: { getAuthHeaders: async () => ({ Authorization: 'Custom x' }) },
    });
    client.configure({
      config: { CAMUNDA_AUTH_STRATEGY: 'BEARER', CAMUNDA_BEARER_TOKEN: 'abc' } as any,
    });
    await client.getTopology();
    expect(seen[0].get('authorization')).toBe('Custom x');
  });
});

describe('authProvider review fixes', () => {
  const ok = async () =>
    new Response(
      JSON.stringify({
        brokers: [],
        clusterSize: 1,
        partitionsCount: 1,
        replicationFactor: 1,
        gatewayVersion: '8.9.0',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  it.each([
    ['BEARER', {}],
    ['BASIC', {}],
    ['OAUTH', {}],
  ])('does not require inactive %s credentials when a provider is set', (strategy) => {
    const mk = () =>
      createCamundaClient({
        fetch: ok,
        env: {},
        config: {
          CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
          CAMUNDA_AUTH_STRATEGY: strategy,
        } as any,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': 'tok-abcdefgh' }) },
      });
    expect(mk).not.toThrow();
    const c = mk();
    expect(() => c.configure({ config: { CAMUNDA_AUTH_STRATEGY: strategy } as any })).not.toThrow();
  });

  it('rejects (does not send uncredentialed) when a provider header is malformed', async () => {
    let sent = 0;
    const client = createCamundaClient({
      fetch: async () => {
        sent++;
        return ok();
      },
      env: {},
      config: { CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2' } as any,
      authProvider: {
        getAuthHeaders: async () => ({ Authorization: 'ok-value', 'X-Signature': 'a\nb' }),
      },
    });
    await expect(client.getTopology()).rejects.toBeDefined();
    expect(sent).toBe(0);
  });

  it('redacts current and rotated provider header values from requestError telemetry', async () => {
    let n = 0;
    const errs: string[] = [];
    const client = createCamundaClient({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        throw new Error(`boom ${req.headers.get('x-access-token')}`);
      },
      env: {},
      config: {
        CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
      telemetry: { hooks: { requestError: (e: any) => errs.push(JSON.stringify(e)) } },
      authProvider: {
        getAuthHeaders: async () => ({ 'X-Access-Token': `secret-token-${++n}-xyz` }),
      },
    });
    await client.getTopology().catch(() => {});
    await client.getTopology().catch(() => {});
    expect(errs.length).toBeGreaterThan(0);
    for (const e of errs) expect(e).not.toMatch(/secret-token-\d-xyz/);
  });
});

describe('authProvider round-2 review fixes', () => {
  const ok = async () =>
    new Response(
      JSON.stringify({
        brokers: [],
        clusterSize: 1,
        partitionsCount: 1,
        replicationFactor: 1,
        gatewayVersion: '8.9.0',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  const cfg = { CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2' } as any;

  it('does not expose a stateful provider via inspection or serialization', () => {
    const provider = { cached: 'stateful-secret-xyz', getAuthHeaders: async () => ({ A: 'v' }) };
    const client = createCamundaClient({ fetch: ok, config: cfg, authProvider: provider });
    const { inspect } = require('node:util');
    expect(inspect(client, { depth: 6, showHidden: true })).not.toContain('stateful-secret-xyz');
    expect(Object.values(client as any)).not.toContain(provider);
    let json = '';
    try {
      json = JSON.stringify(client);
    } catch {}
    expect(json).not.toContain('stateful-secret-xyz');
  });

  it('redacts whitespace-normalized provider values', async () => {
    const client = createCamundaClient({
      fetch: ok,
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Key': '  padded-cred-123  ' }) },
    });
    await client.getAuthHeaders();
    const redact = (client as any)._outputRedactor();
    expect(redact('echo padded-cred-123 end')).not.toContain('padded-cred-123');
  });

  it('keeps every concurrent request secret redacted', async () => {
    let n = 0;
    const client = createCamundaClient({
      fetch: ok,
      config: cfg,
      authProvider: {
        getAuthHeaders: async () => ({ Authorization: `Custom concurrent-tok-${++n}` }),
      },
    });
    await Promise.all([client.getAuthHeaders(), client.getAuthHeaders(), client.getAuthHeaders()]);
    const redact = (client as any)._outputRedactor();
    for (const i of [1, 2, 3])
      expect(redact(`x Custom concurrent-tok-${i} y`)).not.toContain(`concurrent-tok-${i}`);
  });
});
