import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { tlsDispatcherFactory } from '../src/runtime/auth';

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
    vi.spyOn(tlsDispatcherFactory, 'create').mockImplementation(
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
    vi.spyOn(tlsDispatcherFactory, 'create').mockImplementation(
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
