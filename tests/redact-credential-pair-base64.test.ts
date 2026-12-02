import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { configuredSecretsForRedaction } from '../src/runtime/auth';
import { createRedactor } from '../src/runtime/secretRedaction';

/**
 * #792: base64 of an `id:secret` pair need not contain any encoded form of the secret alone,
 * so the configured redaction inputs must include each credential pair (OAuth and Basic).
 */
function b64(s: string) {
  return Buffer.from(s, 'utf8').toString('base64');
}
function b64url(s: string) {
  return b64(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('credential pair redaction', () => {
  const cases = [
    {
      name: 'oauth',
      pair: 'client:s3cr3t-value',
      config: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'client',
        CAMUNDA_CLIENT_SECRET: 's3cr3t-value',
        CAMUNDA_OAUTH_URL: 'https://idp.example/token',
      },
    },
    {
      name: 'basic',
      pair: 'user:pa55-word',
      config: {
        CAMUNDA_AUTH_STRATEGY: 'BASIC',
        CAMUNDA_BASIC_AUTH_USERNAME: 'user',
        CAMUNDA_BASIC_AUTH_PASSWORD: 'pa55-word',
      },
    },
  ] as const;
  for (const c of cases) {
    it(`redacts base64 of the ${c.name} id:secret pair in URLs and previews`, () => {
      const client = createCamundaClient({ config: c.config as never });
      const secrets = configuredSecretsForRedaction((client as any)._config);
      const redact = createRedactor(secrets);
      for (const enc of [b64(c.pair), b64url(c.pair)]) {
        expect(b64(c.pair)).not.toContain(b64(c.pair.split(':')[1]));
        const url = `https://idp.example/x/${enc}/y`;
        expect(redact(url)).not.toContain(enc);
        expect(redact(JSON.stringify({ note: enc }))).not.toContain(enc);
      }
    });
  }
});

describe('btoa (Latin-1) base64 of non-ASCII credentials', () => {
  // Browser Basic auth uses btoa(pair), which encodes each code unit as one byte, unlike UTF-8.
  for (const pair of ['user:pä55', 'ü:ñé-secret', 'a:ÿ+/?>']) {
    it(`redacts every btoa form of ${JSON.stringify(pair)} without Buffer`, () => {
      const redact = createRedactor([pair]);
      const std = btoa(pair);
      const url = std.replace(/\+/g, '-').replace(/\//g, '_');
      const forms = [std, std.replace(/=+$/, ''), url, url.replace(/=+$/, '')];
      const g = globalThis as { Buffer?: unknown };
      const saved = g.Buffer;
      try {
        g.Buffer = undefined;
        const bufferFree = createRedactor([pair]);
        for (const f of forms) {
          expect(bufferFree(`Authorization: Basic ${f} end`)).not.toContain(f);
        }
      } finally {
        g.Buffer = saved;
      }
      for (const f of forms) expect(redact(`x=${f}&y`)).not.toContain(f);
    });
  }
});
