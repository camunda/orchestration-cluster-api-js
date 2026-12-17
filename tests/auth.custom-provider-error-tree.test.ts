import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

// Residual redaction findings from #999 (tracked in #1017). Each check covers a class:
// every malformed header shape, every way a request settles, every error-tree shape.
const S = 'zq7Kv9WpXr2LmN4t';
const cfg = (attempts = 1) =>
  ({
    CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1/v2',
    CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: attempts,
  }) as any;
const dump = (e: unknown) =>
  inspect(e, { depth: 20, showHidden: true }) +
  String(e) +
  JSON.stringify(e, e && typeof e === 'object' ? Object.getOwnPropertyNames(e) : undefined);

const malformed: Array<[string, Record<string, string>]> = [
  ['newline in value', { 'X-Key': `a\n${S}` }],
  ['NUL in value', { 'X-Key': `${S}\u0000` }],
  ['credential in an invalid name', { [`X ${S}`]: 'v' }],
  ['non-Latin-1 value', { 'X-Key': `${S}\u0100` }],
];

describe('authProvider: a malformed credential never leaks through an SDK error', () => {
  for (const [label, hdrs] of malformed) {
    it(`interceptor path: ${label}`, async () => {
      const client: any = createCamundaClient({
        fetch: async () => new Response('{}'),
        env: {},
        config: cfg(),
        authProvider: { getAuthHeaders: async () => hdrs },
      });
      const e = await client.getTopology().catch((x: unknown) => x);
      expect(e).toBeDefined();
      expect(dump(e)).not.toContain(S);
    });
    it(`direct lookup sent through the client fetch: ${label}`, async () => {
      let sent = false;
      const client: any = createCamundaClient({
        fetch: async () => {
          sent = true;
          return new Response('{}');
        },
        env: {},
        config: cfg(),
        authProvider: { getAuthHeaders: async () => hdrs },
      });
      const h = await client.getAuthHeaders();
      const e = await client
        ._fetch('http://127.0.0.1:1/v2/topology', { headers: h })
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(dump(e)).not.toContain(S);
      if (label !== 'non-Latin-1 value') expect(sent).toBe(false);
    });
  }
});

describe('authProvider: provider values are released on every settle path', () => {
  type Mode = 'ok' | '500' | '503' | 'throw' | 'cancel';
  for (const mode of ['ok', '500', '503', 'throw', 'cancel'] as Mode[]) {
    it(mode, async () => {
      let n = 0;
      const fetch = async (input: any, init?: any) => {
        if (mode === 'throw') throw new Error('network down');
        if (mode === 'cancel')
          return new Promise<Response>((_, rej) => {
            const sg = init?.signal ?? input?.signal;
            sg?.addEventListener('abort', () => rej(sg.reason));
          });
        return new Response('{"x":1}', { status: mode === 'ok' ? 200 : Number(mode) });
      };
      const client: any = createCamundaClient({
        fetch,
        env: {},
        config: cfg(3),
        authProvider: {
          getAuthHeaders: async () => ({ 'X-Key': n++ === 0 ? S : `rotated-${n}-value-xx` }),
        },
      });
      const p = client.getTopology();
      const settled = p.catch(() => {});
      if (mode === 'cancel') {
        await new Promise((r) => setTimeout(r, 50));
        p.cancel();
      }
      await settled;
      // Rotate the bounded window and held-lookup queue well past their sizes.
      for (let i = 0; i < 80; i++) await client.getAuthHeaders();
      expect(client._outputRedactor()(S)).toBe(S);
    });
  }
});

describe('authProvider: transport error trees are redacted', () => {
  const trees: Array<[string, () => unknown]> = [
    ['frozen error', () => Object.freeze(new Error(`boom ${S}`))],
    ['string cause', () => new Error('boom', { cause: `cause ${S}` })],
    ['frozen with string cause', () => Object.freeze(new Error('boom', { cause: S }))],
    ['aggregate members', () => new AggregateError([new Error(S), S], 'agg')],
    ['nested frozen cause', () => new Error('x', { cause: Object.freeze(new TypeError(S)) })],
  ];
  for (const [label, make] of trees) {
    it(label, async () => {
      const client: any = createCamundaClient({
        fetch: async () => {
          throw make();
        },
        env: {},
        config: cfg(),
        authProvider: { getAuthHeaders: async () => ({ 'X-Key': S }) },
      });
      const e = await client.getTopology().catch((x: unknown) => x);
      expect(e).toBeDefined();
      expect(dump(e)).not.toContain(S);
    });
    it(`unpinned direct fetch: ${label}`, async () => {
      const client: any = createCamundaClient({
        fetch: async () => {
          throw make();
        },
        env: {},
        config: cfg(),
        authProvider: { getAuthHeaders: async () => ({ 'X-Key': S }) },
      });
      // Register the credential in the window, then send headers that carry no known value,
      // so the request is not pinned and only the unpinned catch can redact the echo.
      await client.getAuthHeaders();
      const e = await client
        ._fetch('http://127.0.0.1:1/v2/topology', { headers: { 'X-Other': 'plain' } })
        .catch((x: unknown) => x);
      expect(e).toBeDefined();
      expect(dump(e)).not.toContain(S);
    });
  }
});
