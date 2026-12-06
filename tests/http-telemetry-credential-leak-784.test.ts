import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { node as platformNode } from '../src/runtime/platform/node';
import {
  MAX_BODY_INSPECT_BYTES,
  MAX_BODY_INSPECT_DEPTH,
  MAX_BODY_INSPECT_MS,
} from '../src/runtime/telemetry';

/**
 * #784: no form of a configured credential (OAuth client secret, mTLS private key — inline or
 * file-loaded — and its passphrase), nor a credential carried in a request body, reaches HTTP
 * telemetry hooks, mirrored trace logs, silly body previews or the support logger.
 *
 * Every case drives the public client, built either by the constructor or by configure().
 */

const CLIENT_SECRET = 'cl1ent-S3cr3t+/=&"q\\b-784';
const PASSPHRASE = 'mtls-P4ssphr4se-784!';
const KEY_LINES = [
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC784keyline00001',
  'Zm9vYmFyYmF6cXV4Nzg0a2V5bGluZTAwMDAyMDAwMDAwMDAwMDAwMDAwMDAwMDAw',
  'c2VjcmV0LWtleS1tYXRlcmlhbC03ODQtbGluZS0wMDAwMy0wMDAwMDAwMDAwMDA=',
];
const KEY_PEM = `-----BEGIN PRIVATE KEY-----\n${KEY_LINES.join('\n')}\n-----END PRIVATE KEY-----\n`;
const BODY_PASSWORD = 'b0dy-p4ssw0rd-784';
// Long enough that it cannot occur by chance in a millisecond timestamp, duration or id in
// the captured events (a 6-digit value matched an event's epoch-ms `ts` in CI), and still a
// safe JSON integer.
const NUMERIC_PASSWORD = '864209753186420';
const CERT = '-----BEGIN CERTIFICATE-----\nnot-a-real-cert\n-----END CERTIFICATE-----\n';

const tmp = mkdtempSync(join(tmpdir(), 'c8-784-'));
const KEY_FILE = join(tmp, 'client.key');
writeFileSync(KEY_FILE, KEY_PEM, { mode: 0o600 });
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const CREDENTIALS = [CLIENT_SECRET, PASSPHRASE, KEY_PEM, KEY_PEM.trim(), ...KEY_LINES];

/** Raw, form-, URI- and repeatedly JSON-escaped forms of each credential. */
function leakForms(s: string): string[] {
  const forms = new Set<string>();
  const bases = [s, new URLSearchParams({ x: s }).toString().slice(2), encodeURIComponent(s)];
  for (const b of bases) {
    let cur = b;
    forms.add(cur);
    for (let i = 0; i < 4; i++) {
      cur = JSON.stringify(cur).slice(1, -1);
      forms.add(cur);
    }
  }
  return [...forms];
}

// The epoch-millisecond `ts` on every event is the wall clock, not request data, yet a numeric
// credential can occur in it by chance (1796167735291 contains 735291). Mask it before searching,
// in raw, inspected and JSON-escaped forms alike.
const EPOCH_MS_TS = /(\bts\\*["']?\s*:\s*)\d{13}(?!\d)/g;

function assertNoCredential(value: unknown, extra: string[] = []) {
  const texts = [inspect(value, { depth: Infinity, showHidden: true, getters: true })];
  try {
    texts.push(JSON.stringify(value));
  } catch {
    /* circular */
  }
  for (const t of texts.map((s) => s.replace(EPOCH_MS_TS, '$1<ts>')))
    for (const c of [...CREDENTIALS, ...extra])
      for (const f of leakForms(c))
        expect(t.includes(f), `leaked form of a credential: ${f}`).toBe(false);
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const config = (mtls: 'inline' | 'file', level = 'silly') => ({
  CAMUNDA_REST_ADDRESS: 'https://api.test',
  CAMUNDA_TOKEN_AUDIENCE: 'api.test',
  CAMUNDA_OAUTH_URL: 'https://auth.test/oauth/token',
  CAMUNDA_OAUTH_RETRY_MAX: 1,
  CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: 1,
  CAMUNDA_CLIENT_ID: 'id',
  CAMUNDA_CLIENT_SECRET: CLIENT_SECRET,
  CAMUNDA_AUTH_STRATEGY: 'OAUTH',
  CAMUNDA_MTLS_CERT: CERT,
  ...(mtls === 'inline' ? { CAMUNDA_MTLS_KEY: KEY_PEM } : { CAMUNDA_MTLS_KEY_PATH: KEY_FILE }),
  CAMUNDA_MTLS_KEY_PASSPHRASE: PASSPHRASE,
  CAMUNDA_SDK_LOG_LEVEL: level,
});

/** Build a client by the constructor or by configure(), with every sink captured. */
function build(path: 'constructor' | 'configure()', mtls: 'inline' | 'file', fetchImpl: Fetch) {
  const captured: unknown[] = [];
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
  const opts = {
    fetch: fetchImpl as any,
    config: config(mtls) as any,
    log: { level: 'silly' as const, transport: push },
    telemetry: { hooks, mirrorToLog: true, correlation: true },
  };
  let client: any;
  if (path === 'constructor') client = createCamundaClient(opts);
  else {
    client = createCamundaClient({ config: config(mtls, 'silent') as any });
    client.configure(opts);
  }
  client._supportLogger = { log: push };
  return { client, captured };
}

const PATHS = ['constructor', 'configure()'] as const;
const MTLS = ['inline', 'file'] as const;

describe('#784 item 4: mTLS key material never reaches telemetry or logs', () => {
  // A fetch that echoes the TLS material carried by the request's dispatcher (as a proxying
  // wrapper might). The dispatcher is stubbed so its material is observable.
  const thrown: string[] = [];
  const echoAgent: Fetch = async (_i, init) => {
    const o = (init as any)?.dispatcher?.__tls ?? {};
    const msg = `tls failure key=${o.key} passphrase=${o.passphrase} json=${JSON.stringify({ key: o.key })}`;
    thrown.push(msg);
    throw new Error(msg);
  };
  beforeEach(() => {
    thrown.length = 0;
    vi.spyOn(platformNode as any, 'createTlsDispatcher').mockImplementation(
      (tls: any) => ({ __tls: { ...tls } }) as any
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  for (const path of PATHS)
    for (const mtls of MTLS)
      it(`${path}, ${mtls} key: token request failure`, async () => {
        const { client, captured } = build(path, mtls, echoAgent);
        const err = await client._auth.getAuthHeaders().catch((e: unknown) => e);
        expect(err).toBeTruthy();
        // The injected error really carried the secrets, so redaction is what is under test.
        expect(thrown.some((m) => m.includes(KEY_LINES[0]))).toBe(true);
        expect(thrown.some((m) => m.includes(PASSPHRASE))).toBe(true);
        expect(captured.some((e: any) => e?.type === 'http.error')).toBe(true);
        expect(captured.some((e: any) => e?.type === 'auth.error')).toBe(true);
        assertNoCredential(captured);
        assertNoCredential(err);
      });
});

describe('#784 item 4: the key loaded for the mTLS agent is redacted after the file changes', () => {
  const thrown: string[] = [];
  const echoAgent: Fetch = async (_i, init) => {
    const o = (init as any)?.dispatcher?.__tls ?? {};
    const msg = `tls failure key=${o.key}`;
    thrown.push(msg);
    throw new Error(msg);
  };
  beforeEach(() => {
    thrown.length = 0;
    vi.spyOn(platformNode as any, 'createTlsDispatcher').mockImplementation(
      (tls: any) => ({ __tls: { ...tls } }) as any
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  for (const path of PATHS)
    for (const change of ['rotated', 'deleted'] as const)
      it(`${path}: key file ${change} before the first request`, async () => {
        const dir = mkdtempSync(join(tmpdir(), 'c8-784-rot-'));
        const file = join(dir, 'client.key');
        writeFileSync(file, KEY_PEM, { mode: 0o600 });
        try {
          const captured: unknown[] = [];
          const push = (e: unknown) => {
            captured.push(e);
          };
          const cfg = { ...config('file'), CAMUNDA_MTLS_KEY_PATH: file };
          const opts = {
            fetch: echoAgent as any,
            config: cfg as any,
            log: { level: 'silly' as const, transport: push },
            telemetry: { hooks: { requestError: push, authError: push }, mirrorToLog: true },
          };
          let client: any;
          if (path === 'constructor') client = createCamundaClient(opts);
          else {
            client = createCamundaClient({
              config: { ...cfg, CAMUNDA_SDK_LOG_LEVEL: 'silent' } as any,
            });
            client.configure(opts);
          }
          client._supportLogger = { log: push };
          if (change === 'rotated')
            writeFileSync(
              file,
              '-----BEGIN PRIVATE KEY-----\nb3RoZXIta2V5LW1hdGVyaWFsLXJvdGF0ZWQtNzg0\n-----END PRIVATE KEY-----\n'
            );
          else rmSync(file);
          const err = await client._auth.getAuthHeaders().catch((e: unknown) => e);
          expect(err).toBeTruthy();
          // The dispatcher holds the key loaded at construction, and the error echoed it.
          expect(thrown.some((m) => m.includes(KEY_LINES[0]))).toBe(true);
          expect(captured.some((e: any) => e?.type === 'http.error')).toBe(true);
          assertNoCredential(captured);
          assertNoCredential(err);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
});

describe('#784 item 3: the response status is sanitized before telemetry', () => {
  const leakyStatus: Fetch = async () => {
    const r = new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
    Object.defineProperty(r, 'status', {
      value: `500 ${CLIENT_SECRET} ${PASSPHRASE} ${KEY_LINES[0]}`,
    });
    return r;
  };
  for (const path of PATHS)
    it(`${path}: a string status carrying credentials is not emitted`, async () => {
      const { client, captured } = build(path, 'inline', leakyStatus);
      const err = await client._auth.getAuthHeaders().catch((e: unknown) => e);
      const ends = captured.filter((e: any) => e?.type === 'http.end') as any[];
      expect(ends.length).toBeGreaterThan(0);
      for (const e of ends) expect(typeof e.status).toBe('number');
      assertNoCredential(captured);
      assertNoCredential(err);
    });
});

/** A fetch whose rejection echoes the request body, whatever its type. */
const echoBody: Fetch = async (input, init) => {
  const b: unknown = init?.body ?? (input instanceof Request ? await input.clone().text() : '');
  let text: string;
  if (typeof b === 'string') text = b;
  else if (b instanceof Blob) text = await b.text();
  else if (b instanceof Uint8Array || b instanceof ArrayBuffer) text = new TextDecoder().decode(b);
  else text = String(b);
  throw new Error(`upstream rejected: ${text}`);
};

describe('#784 item 5: opaque or malformed request bodies withhold the error text', () => {
  const payload = JSON.stringify({ password: BODY_PASSWORD, client_secret: CLIENT_SECRET });
  const bodies: [string, () => BodyInit][] = [
    ['Blob', () => new Blob([payload])],
    ['Uint8Array', () => new TextEncoder().encode(payload)],
    ['ArrayBuffer', () => new TextEncoder().encode(payload).buffer as ArrayBuffer],
    ['malformed JSON', () => `{"password":"${BODY_PASSWORD}", "x": `],
    ['free text', () => `my password is ${BODY_PASSWORD}`],
    [
      'malformed JSON embedded in a JSON string',
      () => JSON.stringify({ payload: `{"password":"${BODY_PASSWORD}","unfinished":` }),
    ],
    [
      'malformed JSON embedded in a form value',
      () => `payload=${encodeURIComponent(`{"password":"${BODY_PASSWORD}","x":`)}`,
    ],
    ['malformed array', () => `[oops, {"password":"${BODY_PASSWORD}"}]`],
    [
      'malformed array embedded in a JSON string',
      () => JSON.stringify({ payload: `[oops, {"password":"${BODY_PASSWORD}"}]` }),
    ],
    [
      'malformed array embedded in a form value',
      () => `payload=${encodeURIComponent(`[oops, {"password":"${BODY_PASSWORD}"}]`)}`,
    ],
    ...(
      [
        ['label-prefixed JSON', `[INFO] {"password":"${BODY_PASSWORD}"}`],
        ['prose-prefixed JSON', `note: {"password":"${BODY_PASSWORD}"}`],
        ['prose-prefixed form field', `note password=${BODY_PASSWORD}`],
        ['single-quoted key', `{'password': '${BODY_PASSWORD}'}`],
        ['YAML-like field', `password: ${BODY_PASSWORD}`],
        ['unspaced colon field', `note password:${BODY_PASSWORD}`],
        ['unquoted-key object', `{password:${BODY_PASSWORD}}`],
        ['colon-bearing password', `note password:${BODY_PASSWORD}:tail`],
        ['colon-bearing YAML-like field', `secret: ${BODY_PASSWORD}:x:y`],
        ['colon-prefixed form field', `note:password=${BODY_PASSWORD}`],
        ['colon-prefixed YAML-like field', `a:secret: ${BODY_PASSWORD}`],
        ['colon-prefixed colon field', `url=x:password:${BODY_PASSWORD}`],
        ['colon-prefixed numeric password', `note:password:${NUMERIC_PASSWORD}`],
        ['namespaced numeric password', `io.camunda:password:${NUMERIC_PASSWORD}`],
        [
          'probe-like numeric password with tail',
          `validate-configuration/io.camunda:password:${NUMERIC_PASSWORD} x`,
        ],
        [
          'probe-shaped value naming a password',
          `validate-configuration/io.camunda:password:${NUMERIC_PASSWORD}`,
        ],
        ['probe-shaped value naming a clientSecret', `x/a.b:clientSecret:${NUMERIC_PASSWORD}`],
        // A real probe version (at most 9 digits, see PROBE_IDENTIFIER), so these values are
        // probe identifiers and exercise the hyphenated-name check rather than the generic
        // field-assignment scan. The `withheld` assertion below is what fails without it.
        ['probe-shaped value naming a client-secret', 'x/a.b:client-secret:1'],
        ['probe-shaped value naming an api-key', 'x/a.b:api-key:1'],
        ['probe-shaped value naming a private-key', 'x/a.b:private-key:1'],
        ['probe-shaped value naming an access-token', 'x/a.b:access-token:1'],
      ] as const
    ).flatMap(([label, text]): [string, () => BodyInit][] => [
      [`${label} embedded in a nested JSON string`, () => JSON.stringify({ a: [{ note: text }] })],
      [`${label} embedded in a form value`, () => `note=${encodeURIComponent(text)}`],
      [
        `${label} embedded in a multipart field`,
        () => {
          const fd = new FormData();
          fd.append('note', text);
          return fd;
        },
      ],
    ]),
    ['numeric password field', () => `{"password":${NUMERIC_PASSWORD}}`],
    ['nested numeric clientSecret', () => `{"a":[{"clientSecret":${NUMERIC_PASSWORD}}]}`],
    [
      'form with an invalid UTF-8 escape',
      () => `payload=%FF${encodeURIComponent(JSON.stringify({ password: BODY_PASSWORD }))}`,
    ],
    [
      'form with an invalid UTF-8 escape in a name',
      () => `n%FF=${encodeURIComponent(JSON.stringify({ password: BODY_PASSWORD }))}`,
    ],
  ];
  for (const path of PATHS)
    for (const [name, body] of bodies)
      it(`${path}: ${name} body`, async () => {
        const { client, captured } = build(path, 'inline', echoBody);
        await expect(
          client._fetch('https://api.test/v2/thing', { method: 'POST', body: body() })
        ).rejects.toThrow();
        const errs = captured.filter((e: any) => e?.type === 'http.error') as any[];
        expect(errs).toHaveLength(1);
        expect(errs[0].message).toMatch(/withheld/);
        assertNoCredential(captured, [BODY_PASSWORD, NUMERIC_PASSWORD]);
      });
});

describe('#784 item 1: nested and array JSON credentials are redacted', () => {
  const nested = JSON.stringify({
    items: [{ auth: { password: BODY_PASSWORD } }, [{ creds: [{ clientSecret: CLIENT_SECRET }] }]],
    meta: { inner: JSON.stringify({ deep: [{ passphrase: PASSPHRASE }] }) },
  });
  for (const path of PATHS)
    it(`${path}: error text and silly preview carry no nested credential`, async () => {
      const { client, captured } = build(path, 'inline', echoBody);
      await expect(
        client._fetch('https://api.test/v2/thing', {
          method: 'POST',
          body: nested,
          headers: { 'content-type': 'application/json' },
        })
      ).rejects.toThrow();
      const errs = captured.filter((e: any) => e?.type === 'http.error') as any[];
      expect(errs).toHaveLength(1);
      // Inspected completely, so the (redacted) text is kept for diagnostics.
      expect(errs[0].message).toContain('upstream rejected');
      assertNoCredential(captured, [BODY_PASSWORD]);
    });

  for (const path of PATHS)
    it(`${path}: a body nested past the depth cap is not walked unbounded`, async () => {
      let deep: unknown = { password: BODY_PASSWORD };
      for (let i = 0; i < MAX_BODY_INSPECT_DEPTH + 10; i++) deep = [deep];
      const { client, captured } = build(path, 'inline', echoBody);
      await expect(
        client._fetch('https://api.test/v2/thing', { method: 'POST', body: JSON.stringify(deep) })
      ).rejects.toThrow();
      const errs = captured.filter((e: any) => e?.type === 'http.error') as any[];
      expect(errs[0].message).toMatch(/withheld/);
      assertNoCredential(captured, [BODY_PASSWORD]);
    });

  for (const path of PATHS)
    it(`${path}: a body over the byte cap is not inspected and its error text is withheld`, async () => {
      const big = JSON.stringify({
        pad: 'x'.repeat(MAX_BODY_INSPECT_BYTES),
        password: BODY_PASSWORD,
      });
      const { client, captured } = build(path, 'inline', echoBody);
      await expect(
        client._fetch('https://api.test/v2/thing', { method: 'POST', body: big })
      ).rejects.toThrow();
      const errs = captured.filter((e: any) => e?.type === 'http.error') as any[];
      expect(errs[0].message).toMatch(/withheld/);
      assertNoCredential(captured, [BODY_PASSWORD]);
    });
});

describe('#784 item 2: Request-clone inspection is bounded by bytes and time', () => {
  for (const path of PATHS)
    it(`${path}: a large Request body is not buffered for a preview, and is delivered intact`, async () => {
      const big = `${JSON.stringify({ password: BODY_PASSWORD })}${' '.repeat(MAX_BODY_INSPECT_BYTES + 10)}`;
      let delivered = '';
      const { client, captured } = build(path, 'inline', async (input) => {
        delivered = await (input as Request).text();
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      });
      const res = await client._fetch(
        new Request('https://api.test/v2/thing', {
          method: 'POST',
          body: big,
          headers: { 'content-type': 'application/json' },
        })
      );
      expect(res.status).toBe(200);
      expect(delivered).toBe(big);
      const text = inspect(captured, { depth: Infinity });
      expect(text).toContain('omitted');
      assertNoCredential(captured, [BODY_PASSWORD]);
    });

  for (const path of PATHS)
    it(`${path}: a Request body that never completes does not stall the request`, async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(`{"password":"${BODY_PASSWORD}"`));
          // never closes
        },
      });
      const req = new Request('https://api.test/v2/thing', {
        method: 'POST',
        body: stream,
        headers: { 'content-type': 'application/json' },
        duplex: 'half',
      } as RequestInit);
      const failing: Fetch = async () => {
        throw new Error(`failed: ${BODY_PASSWORD}`);
      };
      const rebuilt = build(path, 'inline', failing);
      const started = performance.now();
      await expect(rebuilt.client._fetch(req)).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(MAX_BODY_INSPECT_MS + 2000);
      const errs = rebuilt.captured.filter((e: any) => e?.type === 'http.error') as any[];
      expect(errs[0].message).toMatch(/withheld/);
      assertNoCredential(rebuilt.captured, [BODY_PASSWORD]);
    });
});

describe('#804 review round 5: bounded reads and short key lines', () => {
  for (const path of PATHS)
    it(`${path}: a Request body of continuously ready empty chunks does not stall the request`, async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(0));
        },
      });
      const req = new Request('https://api.test/v2/thing', {
        method: 'POST',
        body: stream,
        headers: { 'content-type': 'application/json' },
        duplex: 'half',
      } as RequestInit);
      const failing: Fetch = async () => {
        throw new Error('failed');
      };
      const rebuilt = build(path, 'inline', failing);
      const started = performance.now();
      await expect(rebuilt.client._fetch(req)).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(MAX_BODY_INSPECT_MS + 2000);
    });

  for (const path of PATHS)
    it(`${path}: a short final PEM body line is redacted when quoted alone`, async () => {
      const LAST = 'Qk7=';
      const pem = `-----BEGIN PRIVATE KEY-----\n${KEY_LINES[0]}\n${LAST}\n-----END PRIVATE KEY-----\n`;
      const quote: Fetch = async () => {
        throw new Error(`bad key tail ${LAST}`);
      };
      const captured: unknown[] = [];
      const push = (e: unknown) => void captured.push(e);
      const opts = {
        fetch: quote as any,
        config: { ...config('inline'), CAMUNDA_MTLS_KEY: pem } as any,
        log: { level: 'silly' as const, transport: push },
        telemetry: { hooks: { requestError: push, authError: push }, mirrorToLog: true },
      };
      let client: any;
      if (path === 'constructor') client = createCamundaClient(opts);
      else {
        client = createCamundaClient({ config: config('inline', 'silent') as any });
        client.configure(opts);
      }
      await expect(client._fetch('https://api.test/v2/thing')).rejects.toThrow();
      expect(captured.length).toBeGreaterThan(0);
      expect(inspect(captured, { depth: Infinity })).not.toContain(LAST);
    });
});
