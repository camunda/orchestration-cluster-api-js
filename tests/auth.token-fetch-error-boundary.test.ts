import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { CamundaAuthError, CamundaAuthErrorCode, createAuthFacade } from '../src/runtime/auth';
import { createTestClock } from '../src/runtime/clock';
import type { Logger } from '../src/runtime/logger';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * The token request is a boundary: nothing raw from the fetch leaves it (#756).
 *
 * A user-supplied `fetch` (got/axios wrappers, proxies, instrumentation) can throw errors that
 * carry the request init — and so the `client_secret` form body — in their properties or their
 * message. Every way such an error could escape (the thrown error and its cause chain, telemetry,
 * logger calls) must be free of the secret, for every shape of failure.
 */

const SECRET = 'S3cr3t+/=&"q\\b-756';

function setup(fetchImpl: (input: RequestInfo, init?: RequestInit) => Promise<Response>) {
  const config = hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: 'OAUTH',
      CAMUNDA_CLIENT_ID: 'id',
      CAMUNDA_CLIENT_SECRET: SECRET,
      CAMUNDA_OAUTH_RETRY_MAX: '3',
      CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
    },
  }).config;
  const logged: unknown[] = [];
  const rec = (...args: unknown[]) => {
    logged.push(args);
  };
  const logger: Logger = {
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
    scope: () => logger,
  } as Logger;
  const events: unknown[] = [];
  const hook = (e: unknown) => {
    events.push(e);
  };
  const auth = createAuthFacade(config, {
    fetch: fetchImpl,
    logger,
    clock: createTestClock({ start: 1_700_000_000_000 }),
    telemetryHooks: { authStart: hook, authSuccess: hook, authError: hook, retry: hook },
  });
  return { auth, logged, events };
}

function causeChain(err: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: any = err;
  while (cur && out.length < 20) {
    out.push(cur);
    cur = cur.cause;
  }
  return out;
}

function assertNoSecret(value: unknown) {
  const encoded = new URLSearchParams({ s: SECRET }).toString().slice(2);
  const views = [inspect(value, { depth: Infinity, showHidden: true, getters: true })];
  try {
    views.push(JSON.stringify(value));
  } catch {
    /* circular — inspect covers it */
  }
  for (const v of views) {
    expect(v).not.toContain(SECRET);
    expect(v).not.toContain(encoded);
    expect(v).not.toContain(encodeURIComponent(SECRET));
    expect(v).not.toContain(JSON.stringify(SECRET).slice(1, -1));
  }
}

/** Every shape a foreign fetch error can take that carries the request. */
const throwers: Record<string, (init?: RequestInit) => unknown> = {
  'got-style error with options.body and request': (init) =>
    Object.assign(new Error('Request failed'), {
      name: 'RequestError',
      code: 'ECONNRESET',
      options: { body: init?.body },
      request: init,
    }),
  'axios-style error with config.data': (init) =>
    Object.assign(new Error('Network Error'), {
      code: 'ERR_NETWORK',
      config: { data: init?.body },
    }),
  'error whose message embeds the body': (init) => new Error(`failed POST body=${init?.body}`),
  'error with the request in a nested cause': (init) =>
    new Error('outer', { cause: Object.assign(new Error('inner'), { init }) }),
  'a non-Error value carrying the body': (init) => ({ body: init?.body }),
  'a string containing the body': (init) => `boom ${init?.body}`,
  'a foreign causeless CamundaAuthError carrying the body': (init) =>
    Object.assign(new CamundaAuthError(CamundaAuthErrorCode.TOKEN_PARSE_FAILED, 'x'), {
      request: init,
      body: init?.body,
    }),
  'a foreign CamundaAuthError whose message embeds the secret': () =>
    new CamundaAuthError(CamundaAuthErrorCode.TOKEN_FETCH_FAILED, `secret=${SECRET}`),
  'an error whose name and code carry the secret': () =>
    Object.assign(new Error('boom'), { name: SECRET, code: SECRET }),
  'an error whose name and code carry the form-encoded secret': () =>
    Object.assign(new Error('boom'), {
      name: new URLSearchParams({ s: SECRET }).toString().slice(2),
      code: `client_secret=${encodeURIComponent(SECRET)}`,
    }),
  'an error whose message embeds the JSON-escaped secret': () =>
    new Error(`bad request ${JSON.stringify({ client_secret: SECRET })}`),
  'an error whose message embeds a JSON clientSecret field': () =>
    new Error(`cfg ${JSON.stringify({ clientSecret: SECRET })}`),
  // Getters that pass the type check on the first read, then return an object whose string
  // methods throw a credential-bearing error: each property must be read exactly once.
  ...Object.fromEntries(
    (['message', 'name', 'code'] as const).map((prop) => [
      `an error whose ${prop} getter changes between reads`,
      (init?: RequestInit) => {
        const err = new Error('boom');
        let reads = 0;
        const hostile = () => {
          throw Object.assign(new Error(`getter body=${init?.body}`), { request: init });
        };
        Object.defineProperty(err, prop, {
          configurable: true,
          get: () =>
            reads++ === 0 ? 'ok' : { split: hostile, replace: hostile, slice: hostile, length: 1 },
        });
        return err;
      },
    ])
  ),
  // Hostile Proxies: every trap the sanitizer could trigger throws a credential-bearing error.
  ...Object.fromEntries(
    (['getPrototypeOf', 'get', 'has', 'ownKeys', 'getOwnPropertyDescriptor'] as const).map(
      (trap) => [
        `a Proxy whose ${trap} trap throws the request`,
        (init?: RequestInit) =>
          new Proxy(new Error('proxied'), {
            [trap]: () => {
              throw Object.assign(new Error(`trap body=${init?.body}`), { request: init });
            },
          }),
      ]
    )
  ),
};

describe('token fetch error boundary (#756)', () => {
  for (const [name, make] of Object.entries(throwers)) {
    it(`does not leak client_secret: ${name}`, async () => {
      const fetchImpl = vi.fn(async (_i: RequestInfo, init?: RequestInit) => {
        throw make(init);
      });
      const { auth, logged, events } = setup(fetchImpl as any);
      let caught: unknown;
      try {
        await auth.getAuthHeaders();
      } catch (e) {
        caught = e;
      }
      expect(fetchImpl).toHaveBeenCalled();
      expect(caught).toBeInstanceOf(CamundaAuthError);
      for (const link of causeChain(caught)) assertNoSecret(link);
      assertNoSecret(caught);
      assertNoSecret((caught as Error).message);
      expect(events.length).toBeGreaterThan(0);
      assertNoSecret(events);
      assertNoSecret(logged);
    });
  }

  /** Responses whose properties change between reads or carry the request (#761 review). */
  const responses: Record<string, (init?: RequestInit) => unknown> = {
    'a response whose status getter changes between reads': (init) => {
      let reads = 0;
      return {
        ok: false,
        get status() {
          return reads++ === 0 ? 503 : `body=${init?.body}`;
        },
      };
    },
    'a response whose ok getter changes between reads': (init) => {
      let reads = 0;
      return {
        get ok() {
          return reads++ !== 0;
        },
        status: 500,
        json: async () => ({ error: `body=${init?.body}` }),
      };
    },
    'a response whose status is a credential-bearing string': (init) => ({
      ok: false,
      status: `body=${init?.body}`,
    }),
    'a response whose status getter throws the request': (init) => ({
      ok: false,
      get status() {
        throw Object.assign(new Error(`status body=${init?.body}`), { request: init });
      },
    }),
    'a Proxy response whose get trap throws the request': (init) =>
      new Proxy(
        {},
        {
          get: () => {
            throw Object.assign(new Error(`trap body=${init?.body}`), { request: init });
          },
        }
      ),
  };
  for (const [name, make] of Object.entries(responses)) {
    it(`does not leak client_secret: ${name}`, async () => {
      const fetchImpl = vi.fn(async (_i: RequestInfo, init?: RequestInit) => make(init));
      const { auth, logged, events } = setup(fetchImpl as any);
      const caught: unknown = await auth.getAuthHeaders().then(
        () => undefined,
        (e) => e
      );
      expect(fetchImpl).toHaveBeenCalled();
      expect(caught).toBeInstanceOf(CamundaAuthError);
      for (const link of causeChain(caught)) assertNoSecret(link);
      assertNoSecret((caught as Error).message);
      assertNoSecret(events);
      assertNoSecret(logged);
    });
  }

  it('keeps name, code and HTTP status on the sanitized cause', async () => {
    const { auth } = setup(
      vi.fn(async () => {
        throw Object.assign(new Error('Request failed'), {
          name: 'RequestError',
          code: 'ECONNRESET',
          options: {},
        });
      }) as any
    );
    const err: any = await auth.getAuthHeaders().catch((e) => e);
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.cause.name).toBe('RequestError');
    expect(err.cause.code).toBe('ECONNRESET');
    expect(err.cause.options).toBeUndefined();

    const { auth: auth2 } = setup(vi.fn(async () => ({ ok: false, status: 503 }) as any) as any);
    const err2: any = await auth2.getAuthHeaders().catch((e) => e);
    expect(err2.cause.status).toBe(503);
    expect(err2.message).toContain('HTTP 503');
  });
});
