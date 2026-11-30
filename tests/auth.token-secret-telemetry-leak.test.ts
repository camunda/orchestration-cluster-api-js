import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { createAuthFacade } from '../src/runtime/auth';
import { createTestClock } from '../src/runtime/clock';
import type { Logger } from '../src/runtime/logger';
import { MAX_JSON_ESCAPE_DEPTH, redactSecrets } from '../src/runtime/secretRedaction';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Follow-up to #756 (#774): the client secret must not escape through HTTP telemetry,
 * through repeated JSON escaping, and redaction must never throw for an accepted secret.
 */

const SECRET = 'S3cr3t+/=&"q\\b-774';

/** Every form of `s` a leak check must look for: raw, encoded, and JSON-escaped layers. */
function leakForms(s: string): string[] {
  const forms = new Set<string>();
  const bases = [s, new URLSearchParams({ x: s }).toString().slice(2)];
  try {
    bases.push(encodeURIComponent(s));
  } catch {
    /* unencodable */
  }
  for (const b of bases) {
    let cur = b;
    forms.add(cur);
    for (let i = 0; i < 8; i++) {
      cur = JSON.stringify(cur).slice(1, -1);
      forms.add(cur);
    }
  }
  return [...forms];
}

/** Decode up to `depth` layers of JSON string escaping, returning every intermediate view. */
function decodedViews(text: string, depth = 8): string[] {
  const views = [text];
  let cur = text;
  for (let i = 0; i < depth; i++) {
    try {
      const next = JSON.parse(`"${cur}"`);
      if (typeof next !== 'string' || next === cur) break;
      views.push(next);
      cur = next;
    } catch {
      break;
    }
  }
  return views;
}

function assertNoSecret(value: unknown, secret = SECRET) {
  const text = inspect(value, { depth: Infinity, showHidden: true, getters: true });
  // inspect quotes strings; also check the JSON serialization, and decode escaping layers.
  const raw: string[] = [text];
  try {
    raw.push(JSON.stringify(value));
  } catch {
    /* circular */
  }
  for (const r of raw)
    for (const view of decodedViews(r))
      for (const f of leakForms(secret)) expect(view.includes(f), `leaked form ${f}`).toBe(false);
}

const baseConfig = (secret = SECRET) => ({
  CAMUNDA_REST_ADDRESS: 'https://api.test',
  CAMUNDA_TOKEN_AUDIENCE: 'api.test',
  CAMUNDA_OAUTH_URL: 'https://auth.test/oauth/token',
  CAMUNDA_OAUTH_RETRY_MAX: 2,
  CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: 1,
  CAMUNDA_CLIENT_ID: 'id',
  CAMUNDA_CLIENT_SECRET: secret,
  CAMUNDA_AUTH_STRATEGY: 'OAUTH',
});

/** A fetch whose rejection echoes the request init (as got/axios wrappers and proxies do). */
const echoingFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  throw new Error(
    `request to ${String(input)} failed: init=${JSON.stringify(init)} body=${String(init?.body)}`
  );
};

describe('token request secret never reaches HTTP telemetry or log sinks (#774)', () => {
  function sinks() {
    const captured: unknown[] = [];
    const push = (e: unknown) => {
      captured.push(e);
    };
    return {
      captured,
      hooks: {
        beforeRequest: push,
        afterResponse: push,
        requestError: push,
        authStart: push,
        authSuccess: push,
        authError: push,
        retry: push,
      },
      transport: push,
    };
  }

  it('constructor path: hooks, mirrorToLog and the logger never see the secret', async () => {
    const s = sinks();
    const client = createCamundaClient({
      fetch: echoingFetch as any,
      config: { ...baseConfig(), CAMUNDA_SDK_LOG_LEVEL: 'silly' } as any,
      log: { level: 'silly', transport: s.transport },
      telemetry: { hooks: s.hooks, mirrorToLog: true, correlation: true },
    });
    let err: unknown;
    try {
      await (client as any)._auth.getAuthHeaders();
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(s.captured.some((e: any) => e?.type === 'http.error')).toBe(true);
    assertNoSecret(s.captured);
    assertNoSecret(err);
  });

  it('configure() path: re-wrapped fetch never leaks the secret either', async () => {
    const s = sinks();
    const client = createCamundaClient({
      config: { ...baseConfig(), CAMUNDA_SDK_LOG_LEVEL: 'silent' } as any,
    });
    client.configure({
      fetch: echoingFetch as any,
      config: { ...baseConfig(), CAMUNDA_SDK_LOG_LEVEL: 'silly' } as any,
      log: { level: 'silly', transport: s.transport },
      telemetry: { hooks: s.hooks, mirrorToLog: true, correlation: true },
    });
    let err: unknown;
    try {
      await (client as any)._auth.getAuthHeaders();
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect(s.captured.some((e: any) => e?.type === 'http.error')).toBe(true);
    assertNoSecret(s.captured);
    assertNoSecret(err);
  });
});

function facade(
  secret: string,
  fetchImpl: (i: RequestInfo, init?: RequestInit) => Promise<Response>
) {
  const config = hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: 'OAUTH',
      CAMUNDA_CLIENT_ID: 'id',
      CAMUNDA_CLIENT_SECRET: secret,
      CAMUNDA_OAUTH_RETRY_MAX: '2',
      CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
    },
  }).config;
  const captured: unknown[] = [];
  const rec = (...a: unknown[]) => {
    captured.push(a);
  };
  const logger = {
    level: () => 'silly',
    setLevel: () => {},
    setTransport: () => {},
    error: rec,
    warn: rec,
    info: rec,
    debug: rec,
    trace: rec,
    silly: rec,
    code: rec,
  } as unknown as Logger;
  (logger as any).scope = () => logger;
  const hook = (e: unknown) => {
    captured.push(e);
  };
  const auth = createAuthFacade(config, {
    fetch: fetchImpl,
    logger,
    clock: createTestClock({ start: 1_700_000_000_000 }),
    telemetryHooks: { authStart: hook, authSuccess: hook, authError: hook, retry: hook },
  });
  return { auth, captured };
}

describe('repeated JSON escaping is redacted (#774)', () => {
  for (let depth = 1; depth <= MAX_JSON_ESCAPE_DEPTH; depth++) {
    it(`secret JSON-escaped ${depth} time(s) does not survive`, async () => {
      const { auth, captured } = facade(SECRET, async () => {
        let msg: unknown = { client_secret: SECRET };
        for (let i = 0; i < depth; i++) msg = JSON.stringify(msg);
        throw new Error(String(msg));
      });
      const err = await auth.getAuthHeaders().catch((e) => e);
      expect(err?.name).toBe('CamundaAuthError');
      assertNoSecret(err);
      assertNoSecret(captured);
    });
  }

  it('redactSecrets covers every escaping depth up to the limit, for each base encoding', () => {
    const bases = [
      SECRET,
      new URLSearchParams({ x: SECRET }).toString().slice(2),
      encodeURIComponent(SECRET),
    ];
    for (const f of bases) {
      let cur = f;
      for (let i = 0; i <= MAX_JSON_ESCAPE_DEPTH; i++) {
        expect(redactSecrets(`x ${cur} y`, [SECRET])).not.toContain(cur);
        cur = JSON.stringify(cur).slice(1, -1);
      }
    }
  });
});

describe('an unencodable secret never makes redaction throw (#774)', () => {
  const LONE = 'abc\uD800def';

  it('redactSecrets does not throw for an unpaired surrogate', () => {
    expect(() => redactSecrets(`boom ${LONE}`, [LONE])).not.toThrow();
    expect(redactSecrets(`boom ${LONE}`, [LONE])).not.toContain(LONE);
  });

  it('a failing fetch still retries, emits auth.error and throws CamundaAuthError', async () => {
    let calls = 0;
    const { auth, captured } = facade(LONE, async (_i, init) => {
      calls++;
      throw new Error(`failed with body ${String(init?.body)} secret ${LONE}`);
    });
    const err = await auth.getAuthHeaders().catch((e) => e);
    expect(err?.name).toBe('CamundaAuthError');
    expect(calls).toBe(2);
    expect(captured.some((e: any) => e?.type === 'auth.error')).toBe(true);
    expect(inspect(err, { depth: Infinity })).not.toContain(LONE);
  });
});

describe('redaction fallback edge cases (#774)', () => {
  it('redacts the form-normalized value of a lone-surrogate secret', () => {
    const secret = 'abc\uD800def';
    const normalized = new URLSearchParams(new URLSearchParams({ x: secret }).toString()).get('x');
    expect(redactSecrets(`invalid credential ${normalized}`, [secret])).not.toContain('def');
  });

  it('redacts every re-encoding of the normalized value of a lone-surrogate secret with a space', () => {
    for (const secret of ['abc\uD800 def', 'abc\uDC00 def', 'a b\uD800']) {
      const normalized =
        new URLSearchParams(new URLSearchParams({ x: secret }).toString()).get('x') ?? '';
      const variants = [
        normalized,
        encodeURIComponent(normalized),
        new URLSearchParams({ x: normalized }).toString().slice(2),
        JSON.stringify(encodeURIComponent(normalized)),
      ];
      for (const v of variants) {
        const out = redactSecrets(`invalid credential ${v}`, [secret]);
        expect(out, v).not.toContain('def');
        expect(out, v).not.toMatch(/%20|\+def|EF%BF%BD/);
      }
    }
  });

  it('cuts an escaped member past the escape depth even with an embedded quote', () => {
    const secret = 'prefix"TAIL_SENTINEL_774';
    let s: string = JSON.stringify({ client_secret: secret });
    for (let i = 0; i < MAX_JSON_ESCAPE_DEPTH + 1; i++) s = JSON.stringify(s);
    // unknown secret list: rely on the field-name fallback only
    const out = redactSecrets(`error: ${s}`, []);
    expect(out).not.toContain('TAIL_SENTINEL_774');
    expect(redactSecrets(`error: ${s}`, [secret])).not.toContain('TAIL_SENTINEL_774');
  });

  it('stays linear on long nonmatching backslash runs', () => {
    const text = `${'\\'.repeat(200_000)}x "client_secret" junk`;
    const t0 = performance.now();
    redactSecrets(text, ['s3cr3t']);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('round-4 redaction gaps (#774)', () => {
  function capture() {
    const captured: unknown[] = [];
    const push = (e: unknown) => {
      captured.push(e);
    };
    return { captured, hooks: { requestError: push, beforeRequest: push, afterResponse: push } };
  }

  it('redacts secrets longest-first across all secrets, not per secret', () => {
    const out = redactSecrets('rejected abcPRIVATE_SUFFIX', ['abc', 'abcPRIVATE_SUFFIX']);
    expect(out).not.toContain('PRIVATE_SUFFIX');
  });

  it('redacts header credentials echoed by a bodyless GET error cause (init and Request headers)', async () => {
    const { wrapFetch } = await import('../src/runtime/telemetry');
    const bearer = 'Bearer-Tok3n-774-xyz';
    const basicPw = 'Basic-Pa55-774';
    const basic = Buffer.from(`user:${basicPw}`).toString('base64');
    const cases: Array<[string, (w: any) => Promise<unknown>, string[]]> = [
      [
        'init bearer',
        (w) =>
          w('https://api.test/v2/topology', { headers: { Authorization: `Bearer ${bearer}` } }),
        [bearer],
      ],
      [
        'Request bearer',
        (w) =>
          w(
            new Request('https://api.test/v2/topology', {
              headers: { authorization: `Bearer ${bearer}` },
            })
          ),
        [bearer],
      ],
      [
        'init basic',
        (w) =>
          w('https://api.test/v2/topology', { headers: [['Authorization', `Basic ${basic}`]] }),
        [basic, basicPw],
      ],
    ];
    for (const [name, call, secrets] of cases) {
      const s = capture();
      const failing = async () => {
        const err = new Error('fetch failed');
        (err as any).cause = new Error(`auth ${bearer} ${basic} user:${basicPw}`);
        throw err;
      };
      const wrapped = wrapFetch(failing as any, { hooks: s.hooks as any });
      await expect(call(wrapped), name).rejects.toThrow();
      expect(
        s.captured.some((e: any) => e?.type === 'http.error'),
        name
      ).toBe(true);
      for (const sec of secrets) assertNoSecret(s.captured, sec);
    }
  });

  it('redacts secret fields read from a Request body (no init) when fetch fails', async () => {
    const { wrapFetch } = await import('../src/runtime/telemetry');
    const s = capture();
    const password = 'Req-Pa55word-774';
    const failing = async (input: RequestInfo | URL) => {
      const body = await (input as Request).text();
      throw new Error(`failed with body ${body} pw=${password}`);
    };
    const wrapped = wrapFetch(failing as any, { hooks: s.hooks as any });
    const req = new Request('https://api.test/v2/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'u', password }),
    });
    await expect(wrapped(req)).rejects.toThrow();
    expect(s.captured.some((e: any) => e?.type === 'http.error')).toBe(true);
    assertNoSecret(s.captured, password);
  });

  it('never clones or reads a Request body, for any content type, on success or failure', async () => {
    const { wrapFetch } = await import('../src/runtime/telemetry');
    for (const ctype of [
      'application/json',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
      'application/octet-stream',
    ]) {
      for (const fail of [false, true]) {
        const req = new Request('https://api.test/v2/deployments', {
          method: 'POST',
          headers: { 'content-type': ctype },
          body: 'payload',
        });
        const spies = [
          vi.spyOn(req, 'clone'),
          vi.spyOn(req, 'text'),
          vi.spyOn(req, 'arrayBuffer'),
          vi.spyOn(req, 'formData'),
        ];
        const impl = fail
          ? async () => {
              throw new Error('boom');
            }
          : async () => new Response('{}');
        const wrapped = wrapFetch(impl as any, { hooks: {} as any });
        if (fail) await expect(wrapped(req)).rejects.toThrow();
        else await wrapped(req);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      }
    }
  });

  it('withholds the error message when a failed Request body could not be inspected', async () => {
    const { wrapFetch } = await import('../src/runtime/telemetry');
    const s = capture();
    const failing = async () => {
      throw new Error('failed secret-echo');
    };
    const wrapped = wrapFetch(failing as any, { hooks: s.hooks as any });
    await expect(
      wrapped(
        new Request('https://api.test/v2/users', { method: 'POST', body: '{"password":"x"}' })
      )
    ).rejects.toThrow();
    const err: any = s.captured.find((e: any) => e?.type === 'http.error');
    expect(err.message).not.toContain('secret-echo');
    expect(err.message).toMatch(/withheld/);
  });

  it('keeps a fetch error readable when the URL has ordinary query values, but redacts credential ones', async () => {
    const { wrapFetch } = await import('../src/runtime/telemetry');
    const s = capture();
    const msg = 'connect ECONNREFUSED 127.0.0.1:8080 (true)';
    const failing = async () => {
      throw new Error(`${msg} tok=Qry-T0ken-774 pw=Usr-Pa55-774`);
    };
    const wrapped = wrapFetch(failing as any, { hooks: s.hooks as any });
    await expect(
      wrapped(
        'https://user:Usr-Pa55-774@api.test/v2/jobs?page=1&sort=true&access_token=Qry-T0ken-774'
      )
    ).rejects.toThrow();
    const err: any = s.captured.find((e: any) => e?.type === 'http.error');
    expect(err.message).toContain(msg);
    assertNoSecret(s.captured, 'Qry-T0ken-774');
    assertNoSecret(s.captured, 'Usr-Pa55-774');
  });

  describe('nested and array credentials in an init body are redacted', () => {
    const secret = 'Nested-S3cret-774';
    const bodies: Array<[string, unknown]> = [
      ['two levels deep (JSON)', JSON.stringify({ a: { b: { client_secret: secret } } })],
      ['inside an array (JSON)', JSON.stringify({ items: [{ x: 1 }, { password: secret }] })],
      ['top-level array (JSON)', JSON.stringify([{ token: secret }])],
      ['array value of a secret field', JSON.stringify({ credentials: { apiKey: [secret] } })],
      [
        'JSON in a form value',
        new URLSearchParams({ data: JSON.stringify({ o: { client_secret: secret } }) }),
      ],
      [
        'JSON string in form-encoded text',
        `data=${encodeURIComponent(JSON.stringify([{ password: secret }]))}`,
      ],
    ];
    for (const [name, body] of bodies) {
      it(name, async () => {
        const { wrapFetch } = await import('../src/runtime/telemetry');
        const s = capture();
        const logs: string[] = [];
        const failing = async () => {
          throw new Error(`failed echo ${secret} ${encodeURIComponent(secret)}`);
        };
        const logger: any = {
          scope: () => logger,
          level: () => 'trace',
          trace: (f: () => unknown[]) => logs.push(String(f())),
          silly: (f: () => unknown[]) => logs.push(String(f())),
        };
        const wrapped = wrapFetch(
          failing as any,
          {
            hooks: s.hooks as any,
            mirrorToLog: true,
            logger,
          } as any
        );
        await expect(
          wrapped('https://api.test/v2/users', { method: 'POST', body: body as any })
        ).rejects.toThrow();
        expect(s.captured.some((e: any) => e?.type === 'http.error')).toBe(true);
        assertNoSecret(s.captured, secret);
        expect(logs.join('\n')).not.toContain(secret);
      });
    }
  });

  for (const path of ['constructor', 'configure'] as const) {
    it(`${path} path: the original lone-surrogate secret is redacted from HTTP errors`, async () => {
      const secret = 'abc\uD800def-774';
      const s = capture();
      const fetchImpl = async () => {
        throw new Error(`rejected secret ${secret}`);
      };
      const opts = {
        fetch: fetchImpl as any,
        config: { ...baseConfig(secret), CAMUNDA_SDK_LOG_LEVEL: 'silent' } as any,
        telemetry: { hooks: s.hooks, mirrorToLog: true },
      };
      const client =
        path === 'constructor'
          ? createCamundaClient(opts)
          : createCamundaClient({
              config: { ...baseConfig(), CAMUNDA_SDK_LOG_LEVEL: 'silent' } as any,
            });
      if (path === 'configure') client.configure(opts);
      await expect((client as any)._auth.getAuthHeaders()).rejects.toBeTruthy();
      const errs = s.captured.filter((e: any) => e?.type === 'http.error');
      expect(errs.length).toBeGreaterThan(0);
      for (const e of errs) expect(JSON.stringify(e)).not.toContain('abc\\ud800def');
      for (const e of errs) expect((e as any).message).not.toContain(secret);
    });
  }
});

describe('fetch failure text carrying a password never reaches hooks or sinks (#774)', () => {
  const password = 'Fetch+Pa55/w=rd&"774';
  const cases: { name: string; url: string; init?: RequestInit }[] = [
    {
      name: 'password in a JSON body',
      url: 'https://api.test/v2/users',
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ user: { name: 'u', password } }),
      },
    },
    {
      name: 'password in a form body',
      url: 'https://api.test/oauth/token',
      init: { method: 'POST', body: new URLSearchParams({ grant_type: 'x', password }) },
    },
    {
      name: 'password in the URL query',
      url: `https://api.test/v2/x?password=${encodeURIComponent(password)}`,
    },
    {
      name: 'password in URL userinfo',
      url: `https://u:${encodeURIComponent(password)}@api.test/v2/x`,
    },
  ];
  for (const c of cases) {
    it(`${c.name}: message and cause are redacted in every encoding`, async () => {
      const { wrapFetch } = await import('../src/runtime/telemetry');
      const captured: unknown[] = [];
      const lines: string[] = [];
      const push = (e: unknown) => {
        captured.push(e);
      };
      const echo = async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? String(init.body) : '';
        const err = new Error(`fetch failed for ${String(input)}`);
        (err as any).cause = new Error(
          `body=${body} raw=${password} enc=${encodeURIComponent(password)} json=${JSON.stringify(password)}`
        );
        throw err;
      };
      const logger = { log: (m: string) => lines.push(m) };
      const wrapped = wrapFetch(
        echo as any,
        {
          hooks: { requestError: push, beforeRequest: push, afterResponse: push } as any,
          mirrorToLog: true,
          logger: (() => {
            const rec = (...a: unknown[]) => {
              for (const x of a)
                lines.push(inspect(typeof x === 'function' ? x() : x, { depth: Infinity }));
            };
            const l: any = {
              trace: rec,
              debug: rec,
              info: rec,
              warn: rec,
              error: rec,
              silly: rec,
              level: () => 'silly',
            };
            l.scope = () => l;
            return l;
          })(),
          supportLogger: logger as any,
        } as any
      );
      await expect(wrapped(c.url, c.init)).rejects.toThrow();
      expect(captured.some((e: any) => e?.type === 'http.error')).toBe(true);
      assertNoSecret(captured, password);
      assertNoSecret(lines, password);
    });
  }
});
