import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { CamundaAuthError, createAuthFacade } from '../src/runtime/auth';
import { createTestClock } from '../src/runtime/clock';
import { createSecretRedactor, secretEncodings } from '../src/runtime/secretRedaction';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Value-based redaction (#762): every configured credential is cut from errors leaving the auth
 * layer wherever it appears and however it is encoded — not only from known fields.
 *
 * Property style: for every secret kind × every encoding × every error field, a foreign fetch
 * throws an error carrying that encoding in that field; the error the caller sees must not
 * contain any encoding of the secret.
 */

const CLIENT_SECRET = 'cS3cr3t+/=&"q\\b-762';
const PASSWORD = 'pAssw0rd+/=&"q\\x-762';
const USER = 'demo-user';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.tok3n-762_abcdefgh';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

const encodings: Record<string, (s: string) => string> = {
  raw: (s) => s,
  urlEncoded: (s) => encodeURIComponent(s),
  formEncoded: (s) => new URLSearchParams({ x: s }).toString().slice(2),
  jsonEscaped: (s) => JSON.stringify(s).slice(1, -1),
  base64: (s) => b64(s),
  authorizationBasic: (s) => `Basic ${b64(`${USER}:${s}`)}`,
  authorizationBearer: (s) => `Bearer ${s}`,
};

/** Places an encoded value can hide in an error. */
const fields: Record<string, (v: string) => unknown> = {
  message: (v) => new Error(`failed: ${v}`),
  name: (v) => Object.assign(new Error('x'), { name: v }),
  code: (v) => Object.assign(new Error('x'), { code: v }),
  cause: (v) => new Error('outer', { cause: new Error(`inner ${v}`) }),
  deepCause: (v) =>
    new Error('a', { cause: new Error('b', { cause: Object.assign(new Error('c'), { v }) }) }),
  headersObject: (v) =>
    Object.assign(new Error('x'), { request: { headers: { Authorization: v } } }),
  headersInstance: (v) =>
    Object.assign(new Error('x'), { config: { headers: new Headers({ 'x-cred': v }) } }),
  body: (v) => Object.assign(new Error('x'), { options: { body: `client_id=a&blob=${v}` } }),
  responseBody: (v) => Object.assign(new Error('x'), { response: { data: { echoed: [v] } } }),
  arbitraryKey: (v) => Object.assign(new Error('x'), { somethingUnexpected: { nested: v } }),
  thrownString: (v) => `boom ${v}`,
  thrownObject: (v) => ({ detail: v }),
};

function views(value: unknown): string {
  let json = '';
  try {
    json = JSON.stringify(value);
  } catch {
    /* circular */
  }
  return [
    inspect(value, { depth: Infinity, showHidden: true, getters: true }),
    json,
    String((value as any)?.message ?? ''),
    String((value as any)?.stack ?? ''),
  ].join('\n');
}

function assertClean(value: unknown, secret: string) {
  const text = views(value);
  for (const form of secretEncodings(secret)) expect(text).not.toContain(form);
  expect(text).not.toContain(b64(`${USER}:${secret}`));
}

function oauthFacade(fetchImpl: any) {
  const { config } = hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: 'OAUTH',
      CAMUNDA_CLIENT_ID: 'id',
      CAMUNDA_CLIENT_SECRET: CLIENT_SECRET,
      CAMUNDA_OAUTH_RETRY_MAX: '1',
      CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
    },
  });
  return createAuthFacade(config, {
    fetch: fetchImpl,
    clock: createTestClock({ start: 1_700_000_000_000 }),
  });
}

function basicFacade() {
  const { config } = hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: 'BASIC',
      CAMUNDA_BASIC_AUTH_USERNAME: USER,
      CAMUNDA_BASIC_AUTH_PASSWORD: PASSWORD,
    },
  });
  return createAuthFacade(config);
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected rejection');
}

describe('value-based auth error redaction (#762)', () => {
  for (const [encName, encode] of Object.entries(encodings)) {
    for (const [fieldName, make] of Object.entries(fields)) {
      it(`client secret: ${encName} in ${fieldName}`, async () => {
        const auth = oauthFacade(async () => {
          throw make(encode(CLIENT_SECRET));
        });
        const err = await caught(auth.getAuthHeaders());
        expect(err).toBeInstanceOf(CamundaAuthError);
        assertClean(err, CLIENT_SECRET);
      });

      it(`access token: ${encName} in ${fieldName}`, async () => {
        let calls = 0;
        const auth = oauthFacade(async () => {
          if (calls++ === 0)
            return new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3600 }), {
              status: 200,
            });
          throw make(encode(TOKEN));
        });
        await auth.getAuthHeaders();
        const err = await caught(auth.forceRefresh());
        assertClean(err, TOKEN);
      });

      it(`basic-auth password: ${encName} in ${fieldName}`, async () => {
        const auth = basicFacade();
        auth.registerHeadersHook(() => {
          throw make(encode(PASSWORD));
        });
        const err = await caught(auth.getAuthHeaders());
        assertClean(err, PASSWORD);
      });
    }
  }

  it('keeps the error class, code and non-secret content', async () => {
    const auth = oauthFacade(async () => {
      throw Object.assign(new Error(`ECONNRESET near ${CLIENT_SECRET}`), { code: 'ECONNRESET' });
    });
    const err: any = await caught(auth.getAuthHeaders());
    expect(err).toBeInstanceOf(CamundaAuthError);
    expect(err.code).toBe('TOKEN_FETCH_FAILED');
    expect(err.message).toContain('ECONNRESET near [REDACTED]');
    expect(err.cause.code).toBe('ECONNRESET');
  });

  it('survives hostile proxies and cycles', () => {
    const r = createSecretRedactor([CLIENT_SECRET]);
    const cyc: any = { a: CLIENT_SECRET };
    cyc.self = cyc;
    const out: any = r.deep(cyc);
    expect(out.self).toBe(out);
    expect(out.a).toBe('[REDACTED]');
    const hostile = new Proxy(new Error('p'), {
      getPrototypeOf: () => {
        throw new Error(CLIENT_SECRET);
      },
    });
    expect(views(r.deep({ e: hostile }))).not.toContain(CLIENT_SECRET);
  });

  it('does not alter messages that merely mention basic auth', () => {
    const r = createSecretRedactor([PASSWORD]);
    expect(r.string('Missing basic auth username or password')).toBe(
      'Missing basic auth username or password'
    );
  });

  it('cuts short base64 composites (Basic of a short password)', () => {
    const r = createSecretRedactor(['foo']);
    expect(r.string('Basic dTpmb28=')).not.toContain('dTpmb28');
    expect(r.string(`x ${b64('u:foo')} y`)).not.toContain(b64('u:foo').replace(/=+$/, ''));
  });

  it('matches percent escapes in any hex case', () => {
    const r = createSecretRedactor(['a+/b']);
    for (const v of ['a%2b%2fb', 'a%2B%2fb', 'a%2b%2Fb', 'a%2B%2Fb'])
      expect(r.string(`q=${v}`)).toBe('q=[REDACTED]');
    // literal characters keep their case
    expect(r.string('A%2b%2fb')).toBe('A%2b%2fb');
  });

  it('redacts symbol descriptions', () => {
    const r = createSecretRedactor([PASSWORD]);
    expect(views(r.deep(Symbol(PASSWORD)))).not.toContain(PASSWORD);
    expect(views(r.deep({ detail: Symbol(PASSWORD) }))).not.toContain(PASSWORD);
  });

  it('redacts Headers names as well as values', () => {
    const r = createSecretRedactor(['credential-canary-762']);
    const out = r.deep(new Headers({ 'credential-canary-762': 'public' }));
    expect(views(out)).not.toContain('credential-canary-762');
  });

  it('drops foreign error prototypes (inherited toJSON, inspect hooks, getters)', () => {
    const r = createSecretRedactor([PASSWORD]);
    class Leaky extends Error {
      get leak() {
        return PASSWORD;
      }
      toJSON() {
        return { p: PASSWORD };
      }
      [inspect.custom]() {
        return PASSWORD;
      }
    }
    const out: any = r.deep(new Leaky('x'));
    expect(out).toBeInstanceOf(Error);
    expect(out).not.toBeInstanceOf(Leaky);
    expect(String(out.leak ?? '')).not.toContain(PASSWORD);
    expect(views(out)).not.toContain(PASSWORD);
    const trusted = createSecretRedactor([PASSWORD], {
      trustedErrorPrototypes: [CamundaAuthError.prototype],
    }).deep(new CamundaAuthError('TOKEN_FETCH_FAILED' as any, 'm'));
    expect(trusted).toBeInstanceOf(CamundaAuthError);
  });

  it('redacts a token cleared by a hook before it throws', async () => {
    const auth = oauthFacade(
      async () =>
        new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3600 }), { status: 200 })
    );
    auth.registerHeadersHook((h) => {
      auth.clearCache({ memory: true, disk: true } as any);
      throw new Error(`hook saw ${h.Authorization}`);
    });
    assertClean(await caught(auth.getAuthHeaders()), TOKEN);
  });

  it('redacts mTLS credentials from token-fetch telemetry and errors (inline and key path)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'redact-762-'));
    const KEY = '-----BEGIN PRIVATE KEY-----\nKEYMATERIAL762abc\n-----END PRIVATE KEY-----';
    const PASS = 'mtls-pass-phrase-762';
    try {
      const keyPath = join(dir, 'key.pem');
      writeFileSync(keyPath, KEY);
      for (const keyEnv of [{ CAMUNDA_MTLS_KEY: KEY }, { CAMUNDA_MTLS_KEY_PATH: keyPath }]) {
        const { config } = hydrateConfig({
          env: {
            CAMUNDA_AUTH_STRATEGY: 'OAUTH',
            CAMUNDA_CLIENT_ID: 'id',
            CAMUNDA_CLIENT_SECRET: CLIENT_SECRET,
            CAMUNDA_OAUTH_RETRY_MAX: '2',
            CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
            CAMUNDA_MTLS_KEY_PASSPHRASE: PASS,
            CAMUNDA_MTLS_CERT: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----',
            ...keyEnv,
          } as any,
        });
        const events: unknown[] = [];
        const auth = createAuthFacade(config, {
          fetch: async () => {
            throw new Error(`tls fail ${KEY} ${PASS}`);
          },
          clock: createTestClock({ start: 1_700_000_000_000 }),
          telemetryHooks: {
            authError: (e: unknown) => events.push(e),
            retry: (e: unknown) => events.push(e),
          },
        } as any);
        const err = await caught(auth.getAuthHeaders());
        for (const s of [KEY, PASS, 'KEYMATERIAL762abc']) {
          expect(views(err)).not.toContain(s);
          expect(views(events)).not.toContain(s);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('redacts escaped and percent-encoded spellings that decode to a secret', () => {
    const pct = (t: string) =>
      [...Buffer.from(t, 'utf8')].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('');
    const uni = (t: string) =>
      [...t].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
    const cases: Array<[string, string]> = [
      ['p/ass', 'p\\/ass'],
      ['p/ass', `x=${'p\\/ass'};`],
      ['p+a b', pct('p+a b')],
      ['p+a b', pct('p+a b').toUpperCase()],
      ['p+a b', 'p%2Ba+b'],
      ['secretvalue', `sec${uni('ret')}val%75e`],
      ['secretvalue', `s\\x65cretvalue`],
    ];
    for (const [secret, spelling] of cases) {
      const r = createSecretRedactor([secret]);
      const out = r.string(`before ${spelling} after`);
      expect(out, spelling).not.toContain(spelling);
      expect(out).toContain('before ');
      expect(out).toContain(' after');
      expect(JSON.stringify(r.deep({ detail: spelling }))).not.toContain(spelling);
    }
    // no false positive on unrelated escapes
    expect(createSecretRedactor(['secretvalue']).string('a%20b \\n c')).toBe('a%20b \\n c');
  });

  it('redacts numeric secret values in any non-string primitive', async () => {
    const r = createSecretRedactor(['123456789']);
    const out = r.deep({ n: 123456789, b: 123456789n, keep: 42, flag: true });
    expect(views(out)).not.toContain('123456789');
    expect(out.keep).toBe(42);
    expect(out.flag).toBe(true);
    const { config } = hydrateConfig({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'BASIC',
        CAMUNDA_BASIC_AUTH_USERNAME: USER,
        CAMUNDA_BASIC_AUTH_PASSWORD: '123456789',
      },
    });
    const auth = createAuthFacade(config);
    auth.registerHeadersHook(() => {
      throw { detail: 123456789, cause: new Error('x', { cause: { code: 123456789 } }) };
    });
    expect(views(await caught(auth.getAuthHeaders()))).not.toContain('123456789');
  });

  it('redacts a token stored by an overlapping refresh while a fetch is in flight', async () => {
    const TOKEN2 = 'overlap-tok3n-762-zyxwvuts';
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const events: unknown[] = [];
    const { config } = hydrateConfig({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'id',
        CAMUNDA_CLIENT_SECRET: CLIENT_SECRET,
        CAMUNDA_OAUTH_RETRY_MAX: '2',
        CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
      },
    });
    const fetchImpl = async () => {
      const n = calls++;
      if (n === 0) {
        await gate;
        throw new Error(`stale fetch saw ${TOKEN2}`);
      }
      if (n === 1)
        return new Response(JSON.stringify({ access_token: TOKEN2, expires_in: 3600 }), {
          status: 200,
        });
      throw new Error(`retry saw ${TOKEN2}`);
    };
    const auth = createAuthFacade(config, {
      fetch: fetchImpl,
      clock: createTestClock({ start: 1_700_000_000_000 }),
      telemetryHooks: {
        authError: (e: unknown) => events.push(e),
        retry: (e: unknown) => events.push(e),
      },
    } as any);
    const first = caught(auth.forceRefresh());
    await new Promise((r) => setTimeout(r, 0));
    await auth.forceRefresh();
    expect(calls).toBe(2);
    release();
    assertClean(await first, TOKEN2);
    expect(events.length).toBeGreaterThan(0);
    expect(views(events)).not.toContain(TOKEN2);
  });
});

describe('secret redaction across delimiters and composite encodings (#762)', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const cases: Array<[string, string, string]> = [
    ['escape spanning whitespace', 'p/ass word', 'err "p\\/ass word" x'],
    ['escape spanning ampersand', 'p&ass', 'body=p&\\u0061ss;'],
    ['unicode-escaped backslash', 'p\\q-762', '{"password":"p\\u005cq-762"}'],
    [
      'form-encoded Basic header',
      'foo-762',
      `Authorization=Basic+${encodeURIComponent(b64('demo-user:foo-762'))}`,
    ],
    [
      'URLSearchParams Basic header',
      'foo-762',
      new URLSearchParams({ Authorization: `Basic ${b64('u:foo-762')}` }).toString(),
    ],
    ['form-encoded secret inside Basic', 'p+a b', `Basic ${b64('id:p%2Ba+b')}`],
    ['JSON-escaped secret inside Basic', 'p"q', `Basic ${b64('id:p\\"q')}`],
  ];
  for (const [name, secret, text] of cases) {
    it(`redacts ${name}`, () => {
      const out = createSecretRedactor([secret]).string(text);
      expect(out).toContain('[REDACTED]');
      // nothing left that decodes back to the secret
      expect(createSecretRedactor([secret]).string(out)).toBe(out);
      expect(out).not.toContain(secret);
    });
  }
  it('leaves unrelated text intact', () => {
    expect(createSecretRedactor(['s3cr3t-762']).string('hello world & a=b %41 \\n')).toBe(
      'hello world & a=b %41 \\n'
    );
  });
});

describe('redaction runs on the original text, not on a partly redacted one (#762)', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const secret = 'hunter2hunter2-762';
  const basic = b64(`u:${secret}`);
  // A second configured value that is a fragment of the composite encoding: replacing it
  // literally first used to split the base64 run, so the decoded check no longer saw the secret.
  const fragment = basic.slice(0, 4);
  const encoders: Record<string, (s: string) => string> = {
    raw: (s) => s,
    url: (s) => encodeURIComponent(s),
    doubleUrl: (s) => encodeURIComponent(encodeURIComponent(s)),
    base64: (s) => b64(s),
    base64url: (s) => b64(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
    base64OfUrl: (s) => b64(encodeURIComponent(s)),
    urlOfBase64: (s) => encodeURIComponent(b64(s)),
    basic: (s) => `Basic ${b64(`u:${s}`)}`,
  };
  const leaks = (out: string) => {
    const runs = out.match(/[A-Za-z0-9+/_-]{4,}={0,2}/g) ?? [];
    const decoded = runs.map((r) =>
      Buffer.from(r.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    );
    const all = [out, ...decoded].flatMap((t) => {
      let d = t;
      try {
        d = decodeURIComponent(decodeURIComponent(t));
      } catch {}
      return [t, d];
    });
    return all.some((t) => t.includes('unter2hunter2'));
  };
  it('cuts a composite whose fragment is itself a configured value', () => {
    const out = createSecretRedactor([secret, fragment]).string(`Authorization: Basic ${basic}`);
    expect(leaks(out)).toBe(false);
  });
  for (const [name, enc] of Object.entries(encoders)) {
    it(`${name}: absent from error string and redacted error copy`, () => {
      const r = createSecretRedactor([secret, fragment]);
      const err = new Error(`failed ${enc(secret)} end`, { cause: { attr: enc(secret) } });
      const red = r.deep(err) as Error & { cause: { attr: string } };
      expect(leaks(red.message)).toBe(false);
      expect(leaks(red.cause.attr)).toBe(false);
      expect(leaks(inspect(red, { depth: 5 }))).toBe(false);
    });
  }
});
