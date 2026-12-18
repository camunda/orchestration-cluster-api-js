import { describe, expect, it } from 'vitest';
import { basicCredentialVariants } from '../src/runtime/basicCredentials';
import { wrapFetch } from '../src/runtime/telemetry';

/**
 * #1013: telemetry previews are built before the inner redaction wrapper pins the request's
 * credentials, so the credential a request actually carries must join the preview redactor
 * itself — for every scheme (Bearer, Basic) and every preview (request body, 2xx response).
 * Basic credentials are UTF-8 encoded, so a non-ASCII password must match its UTF-8 decoding.
 */

const STALE_TOKEN = 'st4le-Bearer-T0ken-1013-abcdef';
const UTF8_PASSWORD = 'päss-1013-ünïcode';

function sillyLogger(sink: string[]) {
  const self: any = {
    level: () => 'silly',
    scope: () => self,
    silly: (fn: any) => sink.push((typeof fn === 'function' ? fn() : [fn]).map(String).join(' ')),
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  return self;
}

const cases: Array<[string, string, string]> = [
  ['Bearer', `Bearer ${STALE_TOKEN}`, STALE_TOKEN],
  [
    'Basic (UTF-8 password)',
    `Basic ${Buffer.from(`user:${UTF8_PASSWORD}`, 'utf8').toString('base64')}`,
    UTF8_PASSWORD,
  ],
];

describe('telemetry previews redact the credential the request carries (#1013)', () => {
  for (const [name, header, secret] of cases) {
    it(`${name}: POST body preview and 200 response preview`, async () => {
      const lines: string[] = [];
      const orig = async () =>
        new Response(JSON.stringify({ echoed: secret }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      // knownSecrets no longer names the sent value (e.g. refreshed away).
      const wrapped = wrapFetch(
        orig as any,
        {
          logger: sillyLogger(lines),
          mirrorToLog: true,
          knownSecrets: () => ['some-other-current-secret'],
        } as any
      );
      const res = await wrapped('https://mock.local/v2/thing', {
        method: 'POST',
        headers: { authorization: header, 'content-type': 'application/json' },
        body: JSON.stringify({ note: secret }),
      });
      await res.text();
      const all = lines.join('\n');
      expect(all).toContain('http.body');
      expect(all).toContain('http.response');
      expect(all).not.toContain(secret);
    });
  }
});

describe('basicCredentialVariants', () => {
  it('includes byte-string and UTF-8 decodings of a non-ASCII password', () => {
    const payload = Buffer.from(`user:${UTF8_PASSWORD}`, 'utf8').toString('base64');
    const v = basicCredentialVariants(payload);
    expect(v).toContain(UTF8_PASSWORD);
    expect(v).toContain(`user:${UTF8_PASSWORD}`);
    expect(v).toContain(atob(payload)); // byte-string form kept
    expect(v).toContain('user');
    expect(basicCredentialVariants(payload, false)).not.toContain('user');
  });
  it('returns nothing for non-base64 input', () => {
    expect(basicCredentialVariants('***not base64***')).toEqual([]);
  });
});

describe('telemetry response previews redact sent and current credentials jointly (#1013)', () => {
  it('a credential rotated during a pending request leaks no overlapping suffix', async () => {
    const sentTok = 'abcd-1013-cred-xy';
    const rotated = '1013-cred-xyz-tail';
    const echoed = 'abcd-1013-cred-xyz-tail';
    let current = sentTok;
    const lines: string[] = [];
    const body = JSON.stringify({ echoed });
    const orig = async () => {
      current = rotated; // rotation lands while the request is pending
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const wrapped = wrapFetch(
      orig as any,
      { logger: sillyLogger(lines), mirrorToLog: true, knownSecrets: () => [current] } as any
    );
    const res = await wrapped('https://mock.local/v2/thing', {
      method: 'GET',
      headers: { authorization: `Bearer ${sentTok}` },
    });
    expect(await res.text()).toBe(body); // returned body untouched
    const all = lines.join('\n');
    expect(all).toContain('http.response');
    expect(all).not.toContain('z-tail');
    expect(all).not.toContain('abcd');
  });
});

describe('telemetry response previews retain send-time non-header secrets (#1013)', () => {
  it('a configured secret rotated during a pending request is still redacted', async () => {
    const oldSecret = 'old-mtls-passphrase-1013-q9';
    let current = oldSecret;
    const lines: string[] = [];
    const body = JSON.stringify({ echoed: oldSecret });
    const orig = async () => {
      current = 'new-mtls-passphrase-1013-z7';
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const wrapped = wrapFetch(
      orig as any,
      { logger: sillyLogger(lines), mirrorToLog: true, knownSecrets: () => [current] } as any
    );
    const res = await wrapped('https://mock.local/v2/thing', { method: 'GET' });
    expect(await res.text()).toBe(body);
    const all = lines.join('\n');
    expect(all).toContain('http.response');
    expect(all).not.toContain(oldSecret);
  });
});

describe('a credential rotated by beforeRequest withholds the request body preview (#1013)', () => {
  it('omits the preview instead of logging an exposed suffix', async () => {
    const lines: string[] = [];
    let current = ['abcd-1013-cred-xy'];
    const wrapped = wrapFetch(
      (async () => new Response('ok', { status: 200 })) as any,
      {
        logger: sillyLogger(lines),
        mirrorToLog: true,
        knownSecrets: () => current,
        hooks: {
          beforeRequest: () => {
            current = ['1013-cred-xyz-tail'];
          },
        },
      } as any
    );
    await wrapped('https://mock.local/v2/thing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'abcd-1013-cred-xyz-tail' }),
    });
    const text = lines.join('\n');
    expect(text).toContain('body preview omitted: credentials changed');
    expect(text).not.toContain('z-tail');
  });
});
