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

describe('authProvider round-3 review fixes', () => {
  const ok = async () =>
    new Response(JSON.stringify({ brokers: [], clusterSize: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const cfg = {
    CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
    CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
  } as any;

  it('changes the Falcon selection key when the provider is replaced, not otherwise', async () => {
    const { falconSelectionKey } = await import('../src/runtime/falcon/selection');
    const p1 = { getAuthHeaders: async () => ({ A: 'one' }) };
    const client = createCamundaClient({ fetch: ok, config: cfg, authProvider: p1 });
    const k1 = falconSelectionKey(client as any);
    client.configure({ authProvider: p1 } as any);
    expect(falconSelectionKey(client as any)).toBe(k1);
    client.configure({ authProvider: { getAuthHeaders: async () => ({ A: 'two' }) } } as any);
    expect(falconSelectionKey(client as any)).not.toBe(k1);
  });

  it.each([
    ['bearer payload', { Authorization: 'Bearer bare-tok-123' }, ['bare-tok-123']],
    [
      'decoded Basic credentials',
      { Authorization: `Basic ${btoa('basic-user:basic-pass-456')}` },
      ['basic-user:basic-pass-456', 'basic-pass-456'],
    ],
    ['custom scheme payload', { 'X-Auth': 'Token  custom-tok-789 ' }, ['custom-tok-789']],
  ])('redacts the %s of a provider header', async (_n, hdrs, secrets) => {
    const client = createCamundaClient({
      fetch: ok,
      config: cfg,
      authProvider: { getAuthHeaders: async () => hdrs as Record<string, string> },
    });
    await client.getAuthHeaders();
    const redact = (client as any)._outputRedactor();
    for (const s of secrets) expect(redact(`echo ${s} end`)).not.toContain(s);
  });

  it('keeps in-flight request secrets redacted beyond the history window', async () => {
    let n = 0;
    const errs: string[] = [];
    const logged: string[] = [];
    const client = createCamundaClient({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        // While this request is in flight, other lookups roll the bounded history window.
        for (let i = 0; i < 70; i++) await client.getAuthHeaders();
        logged.push((client as any)._outputRedactor()(`log ${req.headers.get('x-access-token')}`));
        throw new Error(`boom ${req.headers.get('x-access-token')}`);
      },
      env: {},
      config: cfg,
      telemetry: { hooks: { requestError: (e: any) => errs.push(JSON.stringify(e)) } },
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `inflight-${++n}-xyz` }) },
    });
    await client.getTopology().catch(() => {});
    expect(errs.length).toBeGreaterThan(0);
    for (const e of errs) expect(e).not.toContain('inflight-1-xyz');
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain('inflight-1-xyz');
    expect(logged[0]).toMatch(/^log /); // targeted redaction, not the fail-closed fallback
  });

  it('does not follow redirects with provider credentials', async () => {
    const seen: RequestRedirect[] = [];
    const client = createCamundaClient({
      fetch: async (input: RequestInfo | URL) => {
        seen.push((input as Request).redirect);
        return ok();
      },
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': 'redir-tok' }) },
    });
    await client.getTopology();
    expect(seen).toEqual(['error']);
  });

  it('redacts provider values from transport errors and error bodies before releasing pins', async () => {
    for (const mode of ['throw', 'body'] as const) {
      let n = 0;
      const client = createCamundaClient({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const v = req.headers.get('x-access-token');
          if (mode === 'throw') throw new Error(`boom ${v}`, { cause: new Error(`inner ${v}`) });
          return new Response(JSON.stringify({ title: 'bad', detail: `echo ${v}` }), {
            status: 400,
            headers: { 'content-type': 'application/problem+json' },
          });
        },
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `pinval-${++n}-q` }) },
      });
      const err: any = await client.getTopology().then(
        () => undefined,
        (e) => e
      );
      // Roll the history window past the request's value, as concurrent lookups would.
      for (let i = 0; i < 70; i++) await client.getAuthHeaders();
      const dump =
        JSON.stringify(err, Object.getOwnPropertyNames(err ?? {})) +
        String(err?.stack) +
        String(err?.cause?.message);
      expect(dump, mode).not.toContain('pinval-1-q');
    }
  });

  it('sanitizes frozen errors and string causes from a custom fetch', async () => {
    for (const mode of ['frozen', 'stringCause'] as const) {
      let n = 0;
      const client = createCamundaClient({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const v = req.headers.get('x-access-token');
          if (mode === 'frozen') throw Object.freeze(new TypeError(`frozen ${v}`));
          throw new Error('outer', { cause: `str ${v}` });
        },
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `frzval-${++n}-q` }) },
      });
      const err: any = await client.getTopology().then(
        () => undefined,
        (e) => e
      );
      for (let i = 0; i < 70; i++) await client.getAuthHeaders();
      const parts: string[] = [];
      let c: any = err;
      for (let d = 0; d < 8 && c !== undefined; d++) {
        parts.push(typeof c === 'string' ? c : `${c?.message} ${c?.stack} ${c?.name}`);
        c = typeof c === 'object' && c ? c.cause : undefined;
      }
      expect(parts.join('|'), mode).not.toContain('frzval-1-q');
    }
  });

  it('redacts name/code in place and keeps sanitized aggregate members on frozen errors', async () => {
    for (const mode of ['inPlace', 'frozenAggregate'] as const) {
      let n = 0;
      const client = createCamundaClient({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const v = req.headers.get('x-access-token');
          if (mode === 'inPlace') {
            const e: any = new Error(`m ${v}`);
            e.name = `N ${v}`;
            e.code = `C ${v}`;
            throw new Error('outer', { cause: e });
          }
          const a: any = new AggregateError(
            [
              Object.assign(new Error(`a ${v}`), { code: 'ECONNREFUSED' }),
              Object.assign(new Error('b'), { code: 'ECONNRESET' }),
            ],
            `agg ${v}`
          );
          a.code = 'ECONNREFUSED';
          throw new Error('outer', { cause: Object.freeze(a) });
        },
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `nmval-${++n}-q` }) },
      });
      const err: any = await client.getTopology().then(
        () => undefined,
        (e) => e
      );
      for (let i = 0; i < 70; i++) await client.getAuthHeaders();
      const c = err?.cause?.cause ?? err?.cause;
      const dump = JSON.stringify([
        c?.name,
        c?.code,
        c?.message,
        c?.errors?.map((x: any) => x.message),
      ]);
      expect(dump, mode).not.toContain('nmval-1-q');
      if (mode === 'frozenAggregate') {
        expect(Array.isArray(c?.errors), mode).toBe(true);
        expect(c.errors.map((x: any) => x.code)).toEqual(['ECONNREFUSED', 'ECONNRESET']);
      }
    }
  });

  it('sanitizes causes and aggregate members beyond the depth limit', async () => {
    let n = 0;
    const client = createCamundaClient({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const v = req.headers.get('x-access-token');
        let e: any = Object.assign(new AggregateError([new Error(`agg ${v}`)], `deep ${v}`), {
          cause: new Error(`tail ${v}`),
        });
        for (let i = 0; i < 12; i++) e = new Error(`l${i}`, { cause: e });
        throw e;
      },
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `dpval-${++n}-q` }) },
    });
    const err: any = await client.getTopology().then(
      () => undefined,
      (e) => e
    );
    for (let i = 0; i < 70; i++) await client.getAuthHeaders();
    const parts: string[] = [];
    const seen = new Set<unknown>();
    const walk = (c: any) => {
      if (c === undefined || c === null || seen.has(c)) return;
      seen.add(c);
      if (typeof c === 'string') return void parts.push(c);
      parts.push(`${c.message} ${c.stack} ${c.name} ${c.code}`);
      walk(c.cause);
      if (Array.isArray(c.errors)) for (const x of c.errors) walk(x);
    };
    walk(err);
    expect(parts.join('|')).not.toContain('dpval-1-q');
    // The subtree past the depth limit is a redacted placeholder, not the raw (or re-derived) error.
    expect(parts.join('|')).toContain('[error chain truncated]');
    expect(parts.join('|')).not.toContain('deep ');
  });

  it('redacts provider values on requests through client._fetch (Falcon topology probe path)', async () => {
    let n = 0;
    const client: any = createCamundaClient({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const v = new Headers(init?.headers).get('x-access-token');
        if (String(input).endsWith('/throw')) throw new Error(`probe ${v}`, { cause: `c ${v}` });
        return new Response(JSON.stringify({ detail: `echo ${v}` }), { status: 500 });
      },
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `prbval-${++n}-q` }) },
    });
    const h1 = await client.getAuthHeaders();
    const err: any = await client._fetch('http://127.0.0.1:1/v2/throw', { headers: h1 }).then(
      () => undefined,
      (e: unknown) => e
    );
    const h2 = await client.getAuthHeaders();
    const res: Response = await client._fetch('http://127.0.0.1:1/v2/topology', { headers: h2 });
    const body = await res.text();
    for (let i = 0; i < 70; i++) await client.getAuthHeaders();
    expect(`${err?.message} ${err?.stack} ${String(err?.cause)}`).not.toContain('prbval-1-q');
    expect(body).not.toContain('prbval-2-q');
    expect(res.status).toBe(500);
  });

  it('sanitizes structured error metadata and keeps retry metadata', async () => {
    let n = 0;
    const client = createCamundaClient({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const v = req.headers.get('x-access-token');
        const inner = Object.assign(new Error('inner'), { meta: { header: `h ${v}` } });
        throw Object.assign(new Error('boom', { cause: inner }), {
          code: 'ECONNRESET',
          errno: -104,
          details: { headers: { auth: v }, list: [`l ${v}`] },
          [`k ${v}`]: 1,
        });
      },
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `smval-${++n}-q` }) },
    });
    const err: any = await client.getTopology().then(
      () => undefined,
      (e) => e
    );
    for (let i = 0; i < 70; i++) await client.getAuthHeaders();
    const seen = new Set<unknown>();
    const dump = (c: any): string => {
      if (c === null || typeof c !== 'object' || seen.has(c)) return String(c);
      seen.add(c);
      const keys = new Set([...Object.getOwnPropertyNames(c), 'message', 'stack', 'cause']);
      return [...keys].map((k) => `${k}=${dump(c[k])}`).join(',');
    };
    const out = dump(err);
    expect(out).not.toContain('smval-1-q');
    // Retry-classification metadata survives somewhere in the chain.
    expect(out).toContain('ECONNRESET');
    expect(out).toContain('-104');
  });

  it('does not leak secrets through inherited or own serialization hooks of custom errors', async () => {
    const inspect = Symbol.for('nodejs.util.inspect.custom');
    for (const mode of [
      'inheritedToJSON',
      'inheritedInspect',
      'inheritedToString',
      'ownToJSON',
    ] as const) {
      let n = 0;
      const client = createCamundaClient({
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const v = req.headers.get('x-access-token');
          class Leaky extends Error {
            #tok = v;
            toJSON() {
              return { tok: this.#tok };
            }
            [inspect]() {
              return `tok ${this.#tok}`;
            }
            override toString() {
              return `tok ${this.#tok}`;
            }
          }
          const e: any = mode === 'ownToJSON' ? new Error('boom') : new Leaky('boom');
          if (mode === 'ownToJSON') e.toJSON = () => ({ tok: v });
          e.code = 'ECONNRESET';
          throw new Error('outer', { cause: e });
        },
        env: {},
        config: cfg,
        authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': `hkval-${++n}-q` }) },
      });
      const err: any = await client.getTopology().then(
        () => undefined,
        (e) => e
      );
      for (let i = 0; i < 70; i++) await client.getAuthHeaders();
      let out = '';
      for (let c: any = err, d = 0; c && d < 8; c = c.cause, d++) {
        const fn = c[inspect];
        out += JSON.stringify(c) + String(c) + (typeof fn === 'function' ? String(fn.call(c)) : '');
      }
      expect(out, mode).not.toContain('hkval-1-q');
      // Retry metadata survives somewhere in the sanitized chain.
      const codes: unknown[] = [];
      for (let x: any = err, d = 0; x && d < 8; x = x.cause, d++) codes.push(x.code);
      expect(codes, mode).toContain('ECONNRESET');
    }
  });

  it('keeps large JSON error bodies valid and complete while redacting', async () => {
    const big = 'x'.repeat(200_000);
    const client = createCamundaClient({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const v = req.headers.get('x-access-token');
        return new Response(
          JSON.stringify({ title: 'bad', pad: big, detail: `echo ${v}`, type: 'urn:t' }),
          { status: 400, headers: { 'content-type': 'application/problem+json' } }
        );
      },
      env: {},
      config: cfg,
      authProvider: { getAuthHeaders: async () => ({ 'X-Access-Token': 'bigval-q' }) },
    });
    const err: any = await client.getTopology().then(
      () => undefined,
      (e) => e
    );
    const dump = JSON.stringify(err, Object.getOwnPropertyNames(err ?? {}));
    expect(dump).not.toContain('bigval-q');
    expect(dump).toContain('urn:t');
    expect(dump).toContain('echo ');
  });

  it('auto-transport topology probe does not follow redirects with custom headers', async () => {
    const { detectNano } = await import('../src/runtime/falcon/selection');
    const seen: (RequestRedirect | undefined)[] = [];
    const f = (async (_u: any, init?: RequestInit) => {
      seen.push(init?.redirect);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await detectNano('http://h/v2', f, { 'X-Access-Token': 'k' });
    await detectNano('http://h/v2', f, { Authorization: 'Bearer k' });
    expect(seen).toEqual(['error', undefined]);
  });
});
