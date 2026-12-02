import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredSecretsForRedaction, createAuthFacade } from '../src/runtime/auth';
import { wrapFetch } from '../src/runtime/telemetry';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Backport of #799 (#784): mTLS key material and credentials carried in an opaque request
 * body must not reach HTTP telemetry through a fetch error message.
 */

const KEY_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC799keyline';
const KEY = `-----BEGIN PRIVATE KEY-----\n${KEY_BODY}\nQ2xpZW50S2V5TWF0ZXJpYWwtNzk5LXNlY29uZC1saW5l\nU2hvcnQ5OQ==\n-----END PRIVATE KEY-----\n`;
const PASS = 'Pa55phrase-799';

function capture() {
  const captured: any[] = [];
  return { captured, hooks: { requestError: (e: any) => captured.push(e) } };
}

async function failingMessage(body: unknown, echo: string, known?: () => (string | undefined)[]) {
  const s = capture();
  const wrapped = wrapFetch(
    (async () => {
      throw new Error(`boom ${echo}`);
    }) as any,
    { hooks: s.hooks as any, knownSecrets: known }
  );
  await expect(
    wrapped('https://api.test/v2/x', { method: 'POST', body: body as any })
  ).rejects.toThrow();
  const err = s.captured.find((e: any) => e?.type === 'http.error');
  return err.message as string;
}

describe('#799 opaque request bodies withhold the error message', () => {
  const secret = 'opaque-secret-799';
  const variants: [string, () => unknown][] = [
    ['Blob', () => new Blob([`password=${secret}`])],
    ['ArrayBuffer', () => new TextEncoder().encode(`password=${secret}`).buffer],
    ['Uint8Array', () => new TextEncoder().encode(`password=${secret}`)],
    ['ReadableStream', () => new Blob([secret]).stream()],
    ['free text', () => `note password ${secret}`],
    ['invalid UTF-8 form escape', () => `password=raw%FF${secret}`],
    ['nested invalid UTF-8 form escape', () => JSON.stringify({ q: `password=raw%FF${secret}` })],
    ['malformed JSON', () => `{"password":"${secret}"`],
    ['nested malformed JSON', () => JSON.stringify({ payload: `{"password":"${secret}"` })],
    [
      'doubly nested malformed JSON',
      () => JSON.stringify({ a: JSON.stringify({ payload: `[{"password":"${secret}"` }) }),
    ],
    ['nested malformed form', () => JSON.stringify({ payload: `password=raw%GG${secret}` })],
    [
      'nested malformed form, leading &',
      () => JSON.stringify({ payload: `&password=raw%GG${secret}` }),
    ],
    [
      'nested malformed form, text before pair',
      () => JSON.stringify({ payload: `note x&password=a b${secret}` }),
    ],
    [
      'nested malformed form, space before pair',
      () => JSON.stringify({ payload: `note password=a b${secret}` }),
    ],
    ['nested form with raw space', () => JSON.stringify({ payload: `password=a b${secret}` })],
    [
      'form value carrying malformed form',
      () => `payload=${encodeURIComponent(`password=raw%GG${secret}`)}`,
    ],
    [
      'FormData file entry',
      () => {
        const fd = new FormData();
        fd.append('f', new Blob([secret]), 'f.txt');
        return fd;
      },
    ],
  ];
  for (const [name, make] of variants) {
    it(`withholds for ${name}`, async () => {
      const msg = await failingMessage(make(), secret);
      expect(msg).not.toContain(secret);
      expect(msg).toMatch(/withheld/);
    });
  }

  it('still reports a readable, redacted message for a parseable JSON body', async () => {
    const msg = await failingMessage('{"password":"pw-799"}', 'echo pw-799');
    expect(msg).toContain('boom');
    expect(msg).not.toContain('pw-799');
  });
});

describe('#799 mTLS key material is redacted', () => {
  const echoes = [KEY, KEY.trim(), KEY.replace(/\n/g, '\r\n'), KEY_BODY, PASS, 'U2hvcnQ5OQ=='];

  it('inline key and passphrase', async () => {
    const cfg = hydrateConfig({
      env: { CAMUNDA_MTLS_CERT: 'CERT', CAMUNDA_MTLS_KEY: KEY, CAMUNDA_MTLS_KEY_PASSPHRASE: PASS },
    } as any).config;
    for (const echo of echoes) {
      const msg = await failingMessage(undefined, echo, () => configuredSecretsForRedaction(cfg));
      expect(msg).not.toContain(KEY_BODY);
      expect(msg).not.toContain(PASS);
      expect(msg).not.toContain('U2hvcnQ5OQ==');
    }
  });

  it('file-loaded key handed to the agent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtls-799-'));
    try {
      const keyPath = path.join(dir, 'key.pem');
      fs.writeFileSync(keyPath, KEY);
      const cfg = hydrateConfig({
        env: { CAMUNDA_MTLS_CERT: 'CERT', CAMUNDA_MTLS_KEY_PATH: keyPath },
      } as any).config;
      createAuthFacade(cfg);
      for (const echo of echoes.slice(0, 4)) {
        const msg = await failingMessage(undefined, echo, () => configuredSecretsForRedaction(cfg));
        expect(msg).not.toContain(KEY_BODY);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#799 token-request errors redact mTLS secrets', () => {
  it('auth error events and the thrown error omit key material and passphrase', async () => {
    const cfg = hydrateConfig({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'id',
        CAMUNDA_CLIENT_SECRET: 'cs-799',
        CAMUNDA_OAUTH_URL: 'https://auth.test/token',
        CAMUNDA_TOKEN_AUDIENCE: 'aud',
        CAMUNDA_OAUTH_RETRY_MAX: '2',
        CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
        CAMUNDA_MTLS_CERT: 'CERT',
        CAMUNDA_MTLS_KEY: KEY,
        CAMUNDA_MTLS_KEY_PASSPHRASE: PASS,
      },
    } as any).config;
    const events: any[] = [];
    const facade: any = createAuthFacade(cfg, {
      fetch: (async () => {
        throw new Error(`tls fail ${KEY_BODY} ${PASS} U2hvcnQ5OQ==`);
      }) as any,
      telemetryHooks: { authError: (e: any) => events.push(e), retry: (e: any) => events.push(e) },
    } as any);
    let thrown: any;
    try {
      await facade.getAuthHeaders();
    } catch (e) {
      thrown = e;
    }
    const text = JSON.stringify(events) + String(thrown?.message) + String(thrown?.stack);
    for (const s of [KEY_BODY, PASS, 'U2hvcnQ5OQ==']) expect(text).not.toContain(s);
  });
});
