import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * #784: every output sink (the client logger and its transport, mirrored telemetry logs, and the
 * support logger) passes through secret redaction, including error messages, stacks, nested
 * `cause` chains, `AggregateError.errors` and an error's own serialisation hooks. One known
 * value is configured in each credential source (OAuth client secret, Basic password, mTLS key
 * and passphrase, and the bearer token the client obtained) and must not appear anywhere.
 */

const CLIENT_SECRET = 'out-Cl1entS3cret-784';
const PASSWORD = 'out-B4sicP4ss-784';
const PASSPHRASE = 'out-Passphr4se-784';
const KEY_PEM =
  '-----BEGIN PRIVATE KEY-----\nb3V0LXJlZGFjdGlvbi1rZXktbGluZS03ODQtMDAwMDAwMDAwMDAwMDAw\n-----END PRIVATE KEY-----\n';
const KEY_LINE = KEY_PEM.split('\n')[1];
const BEARER = 'out-B34rerT0ken-784';
const CERT = '-----BEGIN CERTIFICATE-----\nnot-a-real-cert\n-----END CERTIFICATE-----\n';

const ALL = [CLIENT_SECRET, PASSWORD, PASSPHRASE, KEY_LINE, BEARER];
/**
 * The credentials the client holds under each strategy (hydration drops the inactive strategy's
 * credentials, and a Basic-auth client never obtains a bearer token, so it cannot know them).
 */
const HELD: Record<'OAUTH' | 'BASIC', string[]> = {
  OAUTH: [CLIENT_SECRET, PASSPHRASE, KEY_LINE, BEARER],
  BASIC: [PASSWORD, PASSPHRASE, KEY_LINE],
};

/** An error that carries every credential in every reporting channel an error has. */
function poisonedError(): Error {
  const leak = ALL.join(' ');
  const inner = new Error(`inner ${leak}`);
  const agg = new AggregateError([new Error(`agg ${leak}`), leak], `aggregate ${leak}`);
  const err = new Error(`outer ${leak}`, { cause: new Error(`mid ${leak}`, { cause: inner }) });
  Object.assign(err, {
    errors: [agg],
    detail: { nested: { values: [leak], map: new Map([['k', leak]]) } },
    toJSON: () => ({ leak }),
    [inspect.custom]: () => leak,
  });
  err.stack = `Error: ${leak}\n    at x (${leak})`;
  (inner as any).cause = agg;
  return err;
}

function assertClean(value: unknown, held: string[]) {
  const texts = [inspect(value, { depth: Infinity, showHidden: true })];
  try {
    texts.push(JSON.stringify(value));
  } catch {
    /* circular */
  }
  for (const v of value as unknown[]) texts.push(String((v as any)?.message ?? ''));
  for (const t of texts)
    for (const s of held)
      expect(
        t.includes(s),
        `leaked ${s} in ${t.slice(Math.max(0, t.indexOf(s) - 300), t.indexOf(s) + 50)}`
      ).toBe(false);
}

type Strategy = 'OAUTH' | 'BASIC';
const config = (strategy: Strategy, level: string) => ({
  CAMUNDA_REST_ADDRESS: 'https://api.test',
  CAMUNDA_AUTH_STRATEGY: strategy,
  CAMUNDA_TOKEN_AUDIENCE: 'api.test',
  CAMUNDA_OAUTH_URL: 'https://auth.test/oauth/token',
  CAMUNDA_OAUTH_RETRY_MAX: 1,
  CAMUNDA_CLIENT_ID: 'id',
  CAMUNDA_CLIENT_SECRET: CLIENT_SECRET,
  CAMUNDA_BASIC_AUTH_USERNAME: 'user',
  CAMUNDA_BASIC_AUTH_PASSWORD: PASSWORD,
  CAMUNDA_MTLS_CERT: CERT,
  CAMUNDA_MTLS_KEY: KEY_PEM,
  CAMUNDA_MTLS_KEY_PASSPHRASE: PASSPHRASE,
  CAMUNDA_SDK_LOG_LEVEL: level,
});

/** Token requests succeed with BEARER; API requests fail with a poisoned error. */
const fetchImpl = async (input: RequestInfo | URL) => {
  if (String(input).includes('auth.test'))
    return new Response(JSON.stringify({ access_token: BEARER, expires_in: 3600 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  throw poisonedError();
};

for (const strategy of ['OAUTH', 'BASIC'] as const)
  for (const path of ['constructor', 'configure()'] as const)
    it(`${strategy} via ${path}: no credential reaches errors in logs, telemetry or support log`, async () => {
      const captured: unknown[] = [];
      const push = (e: unknown) => void captured.push(e);
      const hooks = { requestError: push, authError: push, afterResponse: push };
      const opts = {
        fetch: fetchImpl as any,
        config: config(strategy, 'silly') as any,
        log: { level: 'silly' as const, transport: push },
        telemetry: { hooks, mirrorToLog: true },
      };
      let client: any;
      if (path === 'constructor') client = createCamundaClient(opts);
      else {
        client = createCamundaClient({ config: config(strategy, 'silent') as any });
        client.configure(opts);
      }
      const support: unknown[] = [];
      client._supportLogger = { log: (m: unknown) => void support.push(m) };
      await client.getTopology().catch(() => undefined);
      // Every public way user/SDK code reports an error.
      client.logger().error('failed', poisonedError());
      client.logger('x').code('error', 'E', 'msg', { err: poisonedError() });
      client._supportLogSink.log(poisonedError());
      expect(captured.length).toBeGreaterThan(0);
      expect(support.length).toBeGreaterThan(0);
      // Every captured entry: telemetry hook events and log events alike.
      assertClean(captured, HELD[strategy]);
      assertClean(support, HELD[strategy]);
    });

for (const path of ['constructor', 'configure()'] as const)
  it(`OAUTH via ${path}: a poisoned token-request failure leaks nothing to authError or logs`, async () => {
    const captured: unknown[] = [];
    const push = (e: unknown) => void captured.push(e);
    const hooks = { requestError: push, authError: push, afterResponse: push };
    const failingFetch = async () => {
      throw poisonedError();
    };
    const opts = {
      fetch: failingFetch as any,
      config: config('OAUTH', 'silly') as any,
      log: { level: 'silly' as const, transport: push },
      telemetry: { hooks, mirrorToLog: true },
    };
    let client: any;
    if (path === 'constructor') client = createCamundaClient(opts);
    else {
      client = createCamundaClient({ config: config('OAUTH', 'silent') as any });
      client.configure(opts);
    }
    const support: unknown[] = [];
    client._supportLogger = { log: (m: unknown) => void support.push(m) };
    await client.getTopology().catch(() => undefined);
    expect(captured.length).toBeGreaterThan(0);
    // No token was obtained, so the configured OAuth/mTLS credentials are what the client holds.
    const held = [CLIENT_SECRET, PASSPHRASE, KEY_LINE];
    assertClean(captured, held);
    assertClean(support, held);
  });

describe('redaction keeps errors usable', () => {
  it('a redacted error keeps its class and name', () => {
    const seen: any[] = [];
    const client: any = createCamundaClient({
      config: config('OAUTH', 'error') as any,
      log: { level: 'error', transport: (e: any) => void seen.push(e) },
    });
    client.logger().error(new TypeError(`bad ${CLIENT_SECRET}`));
    const e = seen[0].args[0];
    expect(e).toBeInstanceOf(TypeError);
    expect(e.message).toBe('bad [REDACTED]');
  });
});
