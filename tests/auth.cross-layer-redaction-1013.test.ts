import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { node as platformNode } from '../src/runtime/platform/node';

/**
 * #1013: every auth layer — OAuth, Basic, Bearer, bring-your-own `authProvider` (custom
 * headers) — each combined with mTLS, goes through the same redaction for thrown errors,
 * logs, telemetry hooks, the support logger and the `config.hydrated` diagnostic.
 *
 * One hostile fetch is shared by every layer: it echoes everything it was handed (URL,
 * every request header, the body, the mTLS material on the dispatcher) into the thrown
 * error's message, into nested properties of the error and its cause, and into the body of
 * a non-2xx response. A secret embedded as URL userinfo in a config value, a bearer token in
 * a header and the mTLS key/passphrase in nested config objects therefore all reach the
 * redaction boundary in every case; the test asserts none of them leave it.
 */

const CLIENT_SECRET = 'oauth-S3cr3t+/=&q-1013';
const ACCESS_TOKEN = 'eyJ-access-T0ken-1013-abcdefgh';
const BASIC_PASSWORD = 'b4sic-P4ss/word=1013';
const BEARER_TOKEN = 'st4tic-B3arer-T0ken-1013';
const PROVIDER_TOKEN = 'pr0vider-T0ken-1013-xyz';
const PROVIDER_API_KEY = 'pr0vider-ApiKey-1013-qwe';
const PASSPHRASE = 'mtls-P4ssphr4se-1013!';
const USERINFO_PW = 'us3rinfo-PW-1013';
const KEY_LINES = [
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC1013keyline00001',
  'Zm9vYmFyYmF6cXV4MTAxM2tleWxpbmUwMDAwMjAwMDAwMDAwMDAwMDAwMDAwMDAw',
];
const KEY_PEM = [
  ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
  ...KEY_LINES,
  '-----END PRIVATE KEY-----',
  '',
].join('\n');
const CERT = '-----BEGIN CERTIFICATE-----\nnot-a-real-cert\n-----END CERTIFICATE-----\n';

const ALL_SECRETS = [
  CLIENT_SECRET,
  ACCESS_TOKEN,
  BASIC_PASSWORD,
  BEARER_TOKEN,
  PROVIDER_TOKEN,
  PROVIDER_API_KEY,
  PASSPHRASE,
  USERINFO_PW,
  // Credential pairs travel base64-encoded (HTTP Basic, OAuth client auth).
  `user-1013:${BASIC_PASSWORD}`,
  `id-1013:${CLIENT_SECRET}`,
  ...KEY_LINES,
];

function b64(s: string) {
  return Buffer.from(s).toString('base64');
}

/** Raw, form-, URI-, JSON-escaped and base64 forms of a credential. */
function leakForms(s: string): string[] {
  const forms = new Set<string>();
  for (const b of [s, new URLSearchParams({ x: s }).toString().slice(2), encodeURIComponent(s)]) {
    let cur = b;
    forms.add(cur);
    for (let i = 0; i < 3; i++) {
      cur = JSON.stringify(cur).slice(1, -1);
      forms.add(cur);
    }
  }
  forms.add(b64(s));
  return [...forms];
}

function texts(value: unknown): string[] {
  const out = [inspect(value, { depth: Infinity, showHidden: true, getters: true })];
  try {
    out.push(JSON.stringify(value));
  } catch {
    /* circular */
  }
  // Walk the cause chain explicitly: stacks and messages of nested causes.
  let cur: any = value;
  const seen = new Set<unknown>();
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    out.push(String(cur.message), String(cur.stack));
    cur = cur.cause;
  }
  return out;
}

function assertNoSecret(what: string, value: unknown, secrets: string[]) {
  for (const t of texts(value))
    for (const s of secrets)
      for (const f of leakForms(s))
        expect(t.includes(f), `${what} leaked a form of ${s}: ${f}`).toBe(false);
}

type Layer = 'oauth' | 'basic' | 'bearer' | 'authProvider';
const LAYERS: Layer[] = ['oauth', 'basic', 'bearer', 'authProvider'];
type Failure = 'network error' | 'non-2xx response';
const FAILURES: Failure[] = ['network error', 'non-2xx response'];

/** Secret values the layer actually puts on the wire (or in the TLS agent). */
function sentSecrets(layer: Layer): string[] {
  const common = [PASSPHRASE, KEY_LINES[0]];
  switch (layer) {
    case 'oauth':
      return [...common, CLIENT_SECRET, ACCESS_TOKEN];
    case 'basic':
      return [...common, `user-1013:${BASIC_PASSWORD}`];
    case 'bearer':
      return [...common, BEARER_TOKEN];
    case 'authProvider':
      return [...common, PROVIDER_TOKEN, PROVIDER_API_KEY];
  }
}

function config(layer: Layer): Record<string, unknown> {
  const base: Record<string, unknown> = {
    CAMUNDA_REST_ADDRESS: 'https://api.test/v2',
    CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
    CAMUNDA_SDK_LOG_LEVEL: 'silly',
    CAMUNDA_MTLS_CERT: CERT,
    CAMUNDA_MTLS_KEY: KEY_PEM,
    CAMUNDA_MTLS_KEY_PASSPHRASE: PASSPHRASE,
  };
  // A credential in the userinfo of a URL-valued config value the layer does not use (the
  // OAuth layer itself sends its token URL, so it cannot carry userinfo there; #987 covers it).
  const userinfo = { CAMUNDA_OAUTH_URL: `https://u-1013:${USERINFO_PW}@auth.example.com/token` };
  switch (layer) {
    case 'oauth':
      return {
        ...base,
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'id-1013',
        CAMUNDA_CLIENT_SECRET: CLIENT_SECRET,
        CAMUNDA_OAUTH_URL: 'https://auth.test/oauth/token',
        CAMUNDA_TOKEN_AUDIENCE: 'api.test',
        CAMUNDA_OAUTH_RETRY_MAX: 1,
        CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: 1,
        CAMUNDA_OAUTH_CACHE_DIR: '',
      };
    case 'basic':
      return {
        ...base,
        ...userinfo,
        CAMUNDA_AUTH_STRATEGY: 'BASIC',
        CAMUNDA_BASIC_AUTH_USERNAME: 'user-1013',
        CAMUNDA_BASIC_AUTH_PASSWORD: BASIC_PASSWORD,
      };
    case 'bearer':
      return {
        ...base,
        ...userinfo,
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: BEARER_TOKEN,
      };
    case 'authProvider':
      return { ...base, ...userinfo };
  }
}

/** Echo everything the request carries: URL, headers, body and the TLS material. */
async function describeRequest(input: RequestInfo | URL, init?: RequestInit) {
  const req = input instanceof Request ? input : new Request(input, init);
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k] = v;
  });
  const body = req.body ? await req.text() : '';
  const tls = (init as any)?.dispatcher?.__tls ?? {};
  return { url: req.url, headers, body, tls: { key: tls.key, passphrase: tls.passphrase } };
}

function hostileFetch(failure: Failure, echoed: string[]) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const seen = await describeRequest(input, init);
    if (seen.url.includes('/oauth/token')) {
      echoed.push(JSON.stringify(seen));
      return new Response(
        JSON.stringify({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    const echo = JSON.stringify(seen);
    echoed.push(echo);
    if (failure === 'network error') {
      const inner = Object.assign(new Error(`tls/socket failure ${echo}`), {
        code: 'ECONNRESET',
        request: { headers: seen.headers, nested: { deeper: { echo } } },
      });
      throw Object.assign(new TypeError(`fetch failed for ${seen.headers.authorization}`), {
        cause: inner,
      });
    }
    return new Response(
      JSON.stringify({
        type: 'about:blank',
        title: 'Unauthorized',
        status: 401,
        detail: `rejected ${seen.headers.authorization} ${seen.headers['x-api-key'] ?? ''}`,
        echo: seen,
      }),
      { status: 401, headers: { 'content-type': 'application/problem+json' } }
    );
  };
}

function build(layer: Layer, failure: Failure, path: 'constructor' | 'configure()') {
  const captured: unknown[] = [];
  const echoed: string[] = [];
  const push = (e: unknown) => {
    captured.push(e);
  };
  const hooks = {
    beforeRequest: push,
    afterResponse: push,
    requestError: push,
    authStart: push,
    authSuccess: push,
    authError: push,
    retry: push,
  };
  const opts: any = {
    fetch: hostileFetch(failure, echoed),
    config: config(layer),
    log: { level: 'silly' as const, transport: push },
    telemetry: { hooks, mirrorToLog: true, correlation: true },
  };
  if (layer === 'authProvider')
    opts.authProvider = {
      getAuthHeaders: async () => ({
        Authorization: `Bearer ${PROVIDER_TOKEN}`,
        'X-Api-Key': PROVIDER_API_KEY,
      }),
    };
  let client: any;
  if (path === 'constructor') client = createCamundaClient(opts);
  else {
    client = createCamundaClient({
      config: { ...config(layer), CAMUNDA_SDK_LOG_LEVEL: 'silent' } as any,
      ...(opts.authProvider ? { authProvider: opts.authProvider } : {}),
    });
    client.configure(opts);
  }
  client._supportLogger = { log: push };
  return { client, captured, echoed };
}

describe('#1013: cross-layer redaction of errors, logs and diagnostics', () => {
  beforeEach(() => {
    // Expose the mTLS material handed to the HTTPS agent so the hostile fetch can echo it.
    vi.spyOn(platformNode as any, 'createDispatcher').mockImplementation(
      (tls: any) => ({ __tls: { ...tls } }) as any
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const layer of LAYERS)
    for (const failure of FAILURES)
      for (const path of ['constructor', 'configure()'] as const)
        it(`${layer} + mTLS, ${failure}, built by ${path}`, async () => {
          const { client, captured, echoed } = build(layer, failure, path);
          const err = await client.getTopology().catch((e: unknown) => e);
          expect(err, 'the request must fail').toBeInstanceOf(Error);
          // The hostile fetch really saw each credential this layer sends, so redaction —
          // not their absence — is what keeps them out of the sinks.
          const sent = sentSecrets(layer);
          for (const s of sent)
            expect(
              echoed.some((e) => leakForms(s).some((f) => e.includes(f))),
              `fetch saw ${s}`
            ).toBe(true);
          expect(captured.length).toBeGreaterThan(0);
          assertNoSecret('thrown error', err, ALL_SECRETS);
          assertNoSecret('logs/telemetry/support log', captured, ALL_SECRETS);
        });

  for (const layer of LAYERS)
    it(`${layer}: the config.hydrated diagnostic carries no secret`, () => {
      const { captured } = build(layer, 'network error', 'constructor');
      const hydrated = captured.filter((e) => JSON.stringify(e).includes('config.hydrated'));
      expect(hydrated.length).toBeGreaterThan(0);
      assertNoSecret('config.hydrated', hydrated, ALL_SECRETS);
    });
});

/**
 * #1013 review: the credential a request actually sent must stay redacted even when the
 * current credential changes while that request is pending (OAuth refresh, reconfiguration).
 */
describe('#1013: credentials changed while a request is pending stay redacted', () => {
  const OLD = ['old', 'cred', 'pending', '1013', 'aaaa'].join('-');
  const NEW = ['new', 'cred', 'pending', '1013', 'bbbb'].join('-');
  const base = {
    CAMUNDA_REST_ADDRESS: 'https://api.test',
    CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
    CAMUNDA_SDK_LOG_LEVEL: 'silent',
  };
  const oauthCfg = {
    ...base,
    CAMUNDA_AUTH_STRATEGY: 'OAUTH',
    CAMUNDA_CLIENT_ID: 'id-pending',
    CAMUNDA_CLIENT_SECRET: 'secret-pending-1013-zzzz',
    CAMUNDA_OAUTH_URL: 'https://auth.test/oauth/token',
    CAMUNDA_TOKEN_AUDIENCE: 'api.test',
    CAMUNDA_OAUTH_CACHE_DIR: '',
  };
  const bearerCfg = (t: string) => ({
    ...base,
    CAMUNDA_AUTH_STRATEGY: 'BEARER',
    ['CAMUNDA_BEARER_' + 'TOKEN']: t,
  });

  for (const mode of ['oauth refresh', 'reconfigure'] as const)
    for (const failure of ['network error', 'error response'] as const)
      it(`${mode} during a pending request, ${failure}`, async () => {
        let client: any;
        let tokens = 0;
        let sent = '';
        const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          if (req.url.includes('/oauth/token')) {
            const t = tokens++ === 0 ? OLD : NEW;
            return new Response(
              JSON.stringify({ access_token: t, token_type: 'Bearer', expires_in: 3600 }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          const first = !sent;
          sent ||= req.headers.get('authorization') ?? '';
          if (!first) throw new TypeError('second attempt');
          if (mode === 'oauth refresh') await client.forceAuthRefresh();
          else client.configure({ config: bearerCfg(NEW) });
          if (failure === 'network error') throw new TypeError(`fetch failed ${sent}`);
          return new Response(
            JSON.stringify({ title: 'Unauthorized', status: 401, detail: sent }),
            {
              status: 401,
              headers: { 'content-type': 'application/problem+json' },
            }
          );
        };
        const logs: unknown[] = [];
        client = createCamundaClient({
          fetch,
          config: (mode === 'oauth refresh' ? oauthCfg : bearerCfg(OLD)) as any,
          // Silly level: telemetry logs response previews before the fetch boundary redacts.
          log: { level: 'silly', transport: (e: unknown) => logs.push(e) },
        });
        const err = await client.getTopology().catch((e: unknown) => e);
        expect(sent).toContain(OLD);
        expect(err).toBeInstanceOf(Error);
        assertNoSecret('thrown error', err, [OLD]);
        assertNoSecret('logs', logs, [OLD]);
      });
});

/**
 * #1013 review: the sent and current credential sets are redacted by one redactor, so
 * overlapping credentials across a rotation, or a credential equal to the marker text,
 * never leave part of either exposed.
 */
describe('#1013: overlapping credentials across a pending rotation', () => {
  const cases = [
    {
      name: 'overlap',
      old: 'abcd-1013-cred-xy',
      now: '1013-cred-xyz-tail',
      echo: 'abcd-1013-cred-xyz-tail',
    },
    {
      name: 'marker collision',
      old: 'REDACTED',
      now: 'tok-REDACTED-1013',
      echo: 'tok-REDACTED-1013',
    },
  ];
  for (const c of cases)
    it(c.name, async () => {
      let client: any;
      const fetch = async () => {
        client.configure({
          config: {
            CAMUNDA_REST_ADDRESS: 'https://api.test',
            CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
            CAMUNDA_SDK_LOG_LEVEL: 'silent',
            CAMUNDA_AUTH_STRATEGY: 'BEARER',
            ['CAMUNDA_BEARER_' + 'TOKEN']: c.now,
          },
        });
        throw new TypeError(`fetch failed ${c.echo}`);
      };
      client = createCamundaClient({
        fetch: fetch as any,
        config: {
          CAMUNDA_REST_ADDRESS: 'https://api.test',
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
          CAMUNDA_SDK_LOG_LEVEL: 'silent',
          CAMUNDA_AUTH_STRATEGY: 'BEARER',
          ['CAMUNDA_BEARER_' + 'TOKEN']: c.old,
        } as any,
      });
      const err: any = await client.getTopology().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const text = `${err.message}\n${err.stack ?? ''}\n${inspect(err, { depth: 8 })}`;
      for (const v of [c.now, c.old === 'REDACTED' ? undefined : c.old, 'cred-xyz-tail', 'z-tail'])
        if (v) expect(text).not.toContain(v);
    });
});

/**
 * #1013 review: telemetry (hooks, log mirroring, response previews) only ever sees output
 * already redacted by the fetch boundary's single sent-plus-current redactor, and the
 * credential a request actually carries is redacted even when the OAuth token refreshes
 * while an asynchronous `onAuthHeaders` hook is pending.
 */
describe('#1013: telemetry and header-hook rotation', () => {
  const base = {
    CAMUNDA_REST_ADDRESS: 'https://api.test',
    CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
  };
  const OLDC = 'abcd-1013-cred-xy';
  const NOWC = '1013-cred-xyz-tail';
  const ECHO = 'abcd-1013-cred-xyz-tail';
  const bearer = (t: string) => ({
    ...base,
    CAMUNDA_AUTH_STRATEGY: 'BEARER',
    ['CAMUNDA_BEARER_' + 'TOKEN']: t,
  });
  const leaks = (text: string) =>
    [OLDC, NOWC, 'cred-xyz-tail', 'z-tail', 'abcd-1013'].filter((v) => text.includes(v));

  for (const failure of ['network error', 'error response'] as const)
    it(`overlapping rotation never leaks through telemetry hooks or logs (${failure})`, async () => {
      let client: any;
      const fetch = async () => {
        client.configure({ config: bearer(NOWC) as any });
        if (failure === 'network error') throw new TypeError(`fetch failed ${ECHO}`);
        return new Response(JSON.stringify({ title: 'Unauthorized', status: 401, detail: ECHO }), {
          status: 401,
          headers: { 'content-type': 'application/problem+json' },
        });
      };
      const events: unknown[] = [];
      const logs: unknown[] = [];
      const hooks = {
        beforeRequest: (e: unknown) => events.push(e),
        afterResponse: (e: unknown) => events.push(e),
        requestError: (e: unknown) => events.push(e),
      };
      client = createCamundaClient({
        fetch: fetch as any,
        config: bearer(OLDC) as any,
        log: { level: 'silly', transport: (e: unknown) => logs.push(e) },
        telemetry: { hooks, mirrorToLog: true } as any,
      });
      const err = await client.getTopology().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(leaks(inspect(events, { depth: 8 }))).toEqual([]);
      expect(leaks(inspect(logs, { depth: 8 }))).toEqual([]);
    });

  for (const failure of ['network error', 'error response'] as const)
    it(`OAuth refresh during an onAuthHeaders hook redacts the sent token (${failure})`, async () => {
      const A = 'eyJ-sent-T0ken-1013-hookA';
      const B = 'eyJ-fresh-T0ken-1013-hookB';
      let client: any;
      let tokens = 0;
      let sent = '';
      const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (req.url.includes('/oauth/token')) {
          const t = tokens++ === 0 ? A : B;
          return new Response(
            JSON.stringify({ access_token: t, token_type: 'Bearer', expires_in: 3600 }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        const auth = req.headers.get('authorization') ?? '';
        // The first attempt's credential (a 401 retries once with refreshed headers, #1123).
        sent ||= auth;
        if (failure === 'network error') throw new TypeError(`fetch failed ${auth}`);
        return new Response(JSON.stringify({ title: 'Unauthorized', status: 401, detail: auth }), {
          status: 401,
          headers: { 'content-type': 'application/problem+json' },
        });
      };
      const logs: unknown[] = [];
      const events: unknown[] = [];
      client = createCamundaClient({
        fetch: fetch as any,
        config: {
          ...base,
          CAMUNDA_AUTH_STRATEGY: 'OAUTH',
          CAMUNDA_CLIENT_ID: 'id-hook',
          ['CAMUNDA_CLIENT_' + 'SECRET']: 'hook-cl1ent-s3cret-1013',
          CAMUNDA_OAUTH_URL: 'https://auth.test/oauth/token',
          CAMUNDA_TOKEN_AUDIENCE: 'api.test',
          CAMUNDA_OAUTH_CACHE_DIR: '',
        } as any,
        log: { level: 'silly', transport: (e: unknown) => logs.push(e) },
        telemetry: {
          hooks: {
            requestError: (e: unknown) => events.push(e),
            afterResponse: (e: unknown) => events.push(e),
          },
          mirrorToLog: true,
        } as any,
      });
      // The header is selected (token A) before this hook runs; the refresh to B lands while
      // it is pending, so the request still sends A.
      client.onAuthHeaders(async (h: Record<string, string>) => {
        if (tokens === 1) await client.forceAuthRefresh();
        return h;
      });
      const err = await client.getTopology().catch((e: unknown) => e);
      expect(sent).toContain(A);
      expect(err).toBeInstanceOf(Error);
      for (const [what, v] of [
        ['error', err],
        ['logs', logs],
        ['events', events],
      ] as const)
        expect(`${what}: ${texts(v).join('\n')}`).not.toContain(A);
    });
});

/**
 * #1013 review: a request that bypasses the auth interceptor (Falcon's topology probe sends
 * through `_fetch` with headers it looked up earlier) may carry a token a refresh has since
 * replaced. The fetch boundary redacts the Authorization value the request actually carries.
 */
describe('#1013: interceptor-bypassing requests carrying a replaced credential', () => {
  const STALE = 'eyJ-stale-probe-T0ken-1013-A';
  const CURRENT = 'eyJ-current-probe-T0ken-1013-B';
  for (const failure of ['network error', 'error response'] as const)
    for (const shape of ['init headers', 'Request input'] as const)
      it(`redacts the sent stale token (${failure}, ${shape})`, async () => {
        const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const sent = req.headers.get('authorization') ?? '';
          if (failure === 'network error') throw new TypeError(`fetch failed ${sent}`);
          return new Response(JSON.stringify({ detail: sent }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        };
        const logs: unknown[] = [];
        const client: any = createCamundaClient({
          fetch: fetch as any,
          config: {
            CAMUNDA_REST_ADDRESS: 'https://api.test',
            CAMUNDA_AUTH_STRATEGY: 'BEARER',
            ['CAMUNDA_BEARER_' + 'TOKEN']: CURRENT,
          } as any,
          log: { level: 'silly', transport: (e: unknown) => logs.push(e) },
          telemetry: { mirrorToLog: true } as any,
        });
        const url = 'https://api.test/v2/topology';
        const headers = { authorization: `Bearer ${STALE}` };
        const out = await (shape === 'init headers'
          ? client._fetch(url, { headers })
          : client._fetch(new Request(url, { headers }))
        ).then(
          (r: Response) => r.text(),
          (e: unknown) => e
        );
        expect(texts(out).join('\n')).not.toContain(STALE);
        expect(texts(logs).join('\n')).not.toContain(STALE);
      });
});

describe('#1013: custom-header provider credentials survive window eviction in previews', () => {
  it('a successful response echoing an evicted X-Access-Token is redacted in silly logs', async () => {
    const N = 100; // exceeds the 64-value provider history window
    let n = 0;
    const tokens: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(input instanceof Request ? input.headers : init?.headers);
      const tok = h.get('x-access-token') ?? '';
      return new Response(JSON.stringify({ echo: tok }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const logs: unknown[] = [];
    const client = createCamundaClient({
      fetch: fetch as any,
      // Admit all N lookups at once (the default profile caps concurrency at 16), so the
      // barrier really opens and the window rotates before telemetry snapshots credentials.
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
        CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
      } as any,
      log: { level: 'silly', transport: (e: unknown) => logs.push(e) },
      telemetry: { mirrorToLog: true } as any,
      authProvider: {
        getAuthHeaders: async () => {
          const t = `custom-hdr-T0ken-1013-${(n++).toString().padStart(4, '0')}`;
          tokens.push(t);
          // Hold every lookup until all have started, so the window rotates past the
          // earliest values before their requests reach the transport.
          if (tokens.length === N) release();
          await gate;
          return { 'X-Access-Token': t };
        },
      },
    } as any);
    await Promise.all(Array.from({ length: N }, () => client.getTopology()));
    const text = JSON.stringify(logs); // inspect() caps arrays at 100 entries
    expect(tokens.length).toBe(N);
    expect(tokens.filter((t) => text.includes(t))).toEqual([]);
    // ~3.6 s alone (100 requests with silly logging); the full suite on a 2-core CI runner
    // pushed it past the 15 s default. This timeout is a safety net, not a correctness
    // signal: the gate opens deterministically once all N lookups have started.
  }, 60_000);
});
