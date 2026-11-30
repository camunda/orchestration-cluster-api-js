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
});
