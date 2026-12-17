import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { format, inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient, Secret, type SecretLike } from '../src';
import { allKeys, isSecret } from '../src/runtime/configSchema';
import { node as platformNode } from '../src/runtime/platform/node';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Credentials are held in an opaque `Secret` (#730). These tests cover:
 *  - the `Secret` type itself: every stringify / inspect path yields `[REDACTED]`;
 *  - the canary: each schema secret key gets a unique sentinel, supplied as a plain
 *    string or as a foreign secret holder (the `@camunda8/sdk` hand-off), and no
 *    stringify / inspect / spread / entries view of the hydrated config, the client or
 *    the auth objects shows it — while the real value still reaches the request;
 *  - the `reveal()` allowlist: only the files that send the credential may call it.
 */

const sentinelFor = (key: string) => `SNTNL-${key}-bbbbbbbbbbbbbbbbbbbbbbbb-QZX9`;
const secretKeys = () => allKeys().filter((k) => isSecret(k));

/** Stand-in for `@camunda8/sdk`'s `Secret`: a different class with the same shape. */
class ForeignSecret {
  readonly #v: string;
  constructor(v: string) {
    this.#v = v;
  }
  reveal() {
    return this.#v;
  }
  toString() {
    return '[REDACTED]';
  }
  toJSON() {
    return '[REDACTED]';
  }
}

function allViews(value: unknown): string[] {
  const views = [
    inspect(value, { showHidden: true, depth: Infinity }),
    inspect(value, { showHidden: true, depth: Infinity, getters: true }),
    format('%s', value),
    format('%o', value),
    format('%O', value),
    format('%j', value),
  ];
  try {
    views.push(String(value));
  } catch {
    /* objects without a usable toString */
  }
  try {
    views.push(JSON.stringify(value) ?? '');
  } catch {
    /* circular */
  }
  if (value && typeof value === 'object') {
    views.push(inspect({ ...(value as object) }, { showHidden: true, depth: Infinity }));
    views.push(inspect(Object.entries(value as object), { showHidden: true, depth: Infinity }));
  }
  return views;
}

function expectNoSentinel(value: unknown, label: string) {
  for (const view of allViews(value)) {
    for (const key of secretKeys()) {
      expect(view, `${label}: ${key} leaked`).not.toContain(sentinelFor(key));
    }
  }
}

function configWith(wrap: (v: string) => unknown, strategy: 'BASIC' | 'OAUTH') {
  const cfg: Record<string, unknown> = {
    CAMUNDA_REST_ADDRESS: 'https://mock.local/v2',
    CAMUNDA_AUTH_STRATEGY: strategy,
    CAMUNDA_CLIENT_ID: 'client-id',
    CAMUNDA_OAUTH_URL: 'https://auth.mock.local/token',
    CAMUNDA_BASIC_AUTH_USERNAME: 'user',
    CAMUNDA_MTLS_CERT: '-----BEGIN CERTIFICATE-----\nnot-a-real-cert\n-----END CERTIFICATE-----',
  };
  for (const k of secretKeys()) cfg[k] = wrap(sentinelFor(k));
  return cfg;
}

describe('Secret', () => {
  const s = new Secret('hunter2-SENTINEL');

  it('redacts every string and inspect conversion', () => {
    for (const view of allViews(s)) expect(view).not.toContain('hunter2');
    expect(`${s}`).toBe('[REDACTED]');
    expect(String(s)).toBe('[REDACTED]');
    expect(JSON.stringify({ s })).toBe('{"s":"[REDACTED]"}');
    expect(inspect(s)).toBe('[REDACTED]');
    // biome-ignore lint/style/useTemplate: exercising the + operator's ToPrimitive path
    expect('' + s).toBe('[REDACTED]');
  });

  it('exposes the value only through reveal()', () => {
    expect(s.reveal()).toBe('hunter2-SENTINEL');
    expect(Object.keys(s)).toEqual([]);
    expect(Object.isFrozen(s)).toBe(true);
  });

  it('recognises structurally compatible secrets from another package', () => {
    expect(Secret.isSecret(new ForeignSecret('x'))).toBe(true);
    expect(Secret.isSecret(s)).toBe(true);
    expect(Secret.isSecret('x')).toBe(false);
  });
});

describe.each<{ label: string; wrap: (v: string) => string | SecretLike }>([
  { label: 'plain string', wrap: (v: string) => v },
  { label: 'Secret', wrap: (v: string) => new Secret(v) },
  { label: 'foreign Secret (@camunda8/sdk hand-off)', wrap: (v: string) => new ForeignSecret(v) },
  {
    label: 'enumerable-value holder',
    wrap: (v: string) => {
      const holder = {
        value: v,
        reveal(): string {
          return holder.value;
        },
      };
      return holder;
    },
  },
])('canary: credentials supplied as $label', ({ wrap }) => {
  it('no view of the hydrated configuration shows a credential', () => {
    const hydrated = hydrateConfig({ env: {}, overrides: configWith(wrap, 'BASIC') as any });
    expectNoSentinel(hydrated, 'hydrated');
    expectNoSentinel(hydrated.config, 'config');
    expectNoSentinel(hydrated.config.__raw, '__raw');
    expectNoSentinel(hydrated.config.auth, 'config.auth');
    expectNoSentinel(hydrated.config.oauth, 'config.oauth');
    expectNoSentinel(hydrated.config.mtls, 'config.mtls');
    expectNoSentinel(hydrated.toEffectiveObject(), 'effective');
    expectNoSentinel(hydrated.toProvidedObject(), 'provided');
    expectNoSentinel(hydrated.toDisplayString(), 'display');
    // Every secret key still carries the supplied value.
    for (const k of secretKeys()) {
      expect((hydrated.config.__raw[k] as Secret).reveal()).toBe(sentinelFor(k));
    }
  });

  it('basic auth: no view of the client shows the password, and the header carries it', async () => {
    const seen: string[] = [];
    const client = createCamundaClient({
      config: configWith(wrap, 'BASIC') as any,
      fetch: (async (input: any, init?: RequestInit) => {
        const headers = new Headers(init?.headers ?? (input as Request)?.headers);
        seen.push(headers.get('authorization') ?? '');
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as any,
    });
    expectNoSentinel(client, 'client');
    expectNoSentinel(client.config, 'client.config');
    await client.getTopology().catch(() => undefined);
    const expected = `Basic ${Buffer.from(`user:${sentinelFor('CAMUNDA_BASIC_AUTH_PASSWORD')}`).toString('base64')}`;
    expect(seen).toContain(expected);
  });

  it('oauth: the client secret reaches the token request', async () => {
    const bodies: string[] = [];
    const client = createCamundaClient({
      config: configWith(wrap, 'OAUTH') as any,
      fetch: (async (input: any, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input.url ?? String(input));
        if (new URL(url).host === 'auth.mock.local') {
          bodies.push(String(init?.body));
          return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as any,
    });
    expectNoSentinel(client, 'client');
    await client.getTopology().catch(() => undefined);
    expect(bodies.length).toBeGreaterThan(0);
    expect(new URLSearchParams(bodies[0]).get('client_secret')).toBe(
      sentinelFor('CAMUNDA_CLIENT_SECRET')
    );
    expectNoSentinel(client, 'client after token fetch');
  });

  it('mtls: the private key and passphrase reach the TLS dispatcher', () => {
    const spy = vi.spyOn(platformNode as any, 'createDispatcher');
    try {
      const client = createCamundaClient({ config: configWith(wrap, 'BASIC') as any });
      expectNoSentinel(client, 'client');
      // A dispatcher-setup failure leaves no call, which fails here.
      expect(spy, 'mTLS dispatcher was not created').toHaveBeenCalled();
      const tls = spy.mock.calls.map((c) => c[0]).find((t) => t !== undefined) as any;
      expect(tls, 'no dispatcher carried TLS material').toBeDefined();
      expect(tls.key).toBe(sentinelFor('CAMUNDA_MTLS_KEY'));
      expect(tls.passphrase).toBe(sentinelFor('CAMUNDA_MTLS_KEY_PASSPHRASE'));
    } finally {
      spy.mockRestore();
    }
  });

  it('a retained holder cannot change the credential after construction', () => {
    const holder = {
      value: sentinelFor('CAMUNDA_BASIC_AUTH_PASSWORD'),
      reveal() {
        return this.value;
      },
    };
    const client = createCamundaClient({
      config: { ...configWith(wrap, 'BASIC'), CAMUNDA_BASIC_AUTH_PASSWORD: holder } as any,
    });
    holder.value = 'MUTATED';
    client.configure({ config: {} as any });
    expect((client.config.__raw.CAMUNDA_BASIC_AUTH_PASSWORD as Secret).reveal()).toBe(
      sentinelFor('CAMUNDA_BASIC_AUTH_PASSWORD')
    );
  });

  it('a holder passed to configure() is read once: active config and retained overrides agree', () => {
    for (const k of secretKeys()) {
      let reads = 0;
      const holder = {
        reveal() {
          reads++;
          return `${sentinelFor(k)}-read${reads}`;
        },
      };
      const client = createCamundaClient({ config: configWith(wrap, 'BASIC') as any });
      client.configure({ config: { [k]: holder } as any });
      const active = (client.config.__raw[k] as Secret).reveal();
      expect(reads, `${k} read more than once`).toBe(1);
      client.configure({ config: {} as any });
      expect((client.config.__raw[k] as Secret).reveal(), k).toBe(active);
    }
  });
});

describe('reveal() allowlist', () => {
  // Only the code that sends a credential may read it: the token request, the Basic
  // header and the TLS agent setup (all in auth.ts), plus the Secret module itself.
  // Biome has no `no-restricted-syntax`, so this test is the lint gate.
  const ALLOWED = new Set(['src/runtime/secret.ts', 'src/runtime/auth.ts']);
  const root = join(__dirname, '..');

  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|mts|cts|js)$/.test(name)) out.push(p);
    }
    return out;
  }

  // Any member access to `reveal` — plain, optional (`?.reveal`, `.reveal?.()`) or computed
  // (`['reveal']`) — counts, whether or not it is called on the spot.
  const REVEAL_ACCESS = /(?:\?\.|\.)\s*reveal\b|\[\s*['"`]reveal['"`]\s*\]/;

  it('the reveal() detector catches optional and computed access', () => {
    for (const src of [
      'c.reveal()',
      'c.reveal?.()',
      'c?.reveal()',
      "c['reveal']()",
      'c["reveal"]?.()',
      'const f = c . reveal;',
    ]) {
      expect(REVEAL_ACCESS.test(src), src).toBe(true);
    }
    expect(REVEAL_ACCESS.test('// a later page could reveal a scope')).toBe(false);
  });

  it('no file outside the allowlist accesses .reveal', () => {
    const offenders = walk(join(root, 'src'))
      .map((p) => relative(root, p).split('\\').join('/'))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => REVEAL_ACCESS.test(readFileSync(join(root, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });

  // secretInputToString unwraps a Secret inside secret.ts, so it is a second way to read a
  // credential that the .reveal() scan cannot see. Only config hydration may call it.
  const UNWRAP_ALLOWED = new Set(['src/runtime/secret.ts', 'src/runtime/unifiedConfiguration.ts']);

  it('no file outside the allowlist calls secretInputToString()', () => {
    const offenders = walk(join(root, 'src'))
      .map((p) => relative(root, p).split('\\').join('/'))
      .filter((rel) => !UNWRAP_ALLOWED.has(rel))
      .filter((rel) => /\bsecretInputToString\b/.test(readFileSync(join(root, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
