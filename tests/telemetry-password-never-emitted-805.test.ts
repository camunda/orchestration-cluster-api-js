import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/runtime/secretRedaction';
import { wrapFetch } from '../src/runtime/telemetry';

/**
 * PR 805 (backport of #799): a password must never reach telemetry. Body previews (request and
 * response, silly level) and http.error events are run through the shared secret redaction, so
 * a known credential is masked even where it sits under a non-credential field name, and
 * credential-named fields (password=, client_secret=, "password": ...) are cut from error text.
 */

const PW = 'Hunter2-Pw-805';
const CS = 'Client-Secret-805';
const PASSPHRASE = 'Mtls-Passphrase-805';
const KEY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC805keyline';
const KNOWN = [PW, CS, PASSPHRASE, KEY];

function sillyLogger(lines: string[]) {
  const l: any = {
    level: () => 'silly',
    scope: () => l,
    silly: (f: () => unknown[]) => lines.push(f().map(String).join(' ')),
    trace: (...a: any[]) =>
      lines.push((typeof a[0] === 'function' ? a[0]() : a).map(String).join(' ')),
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  return l;
}

function forms(s: string) {
  return [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)];
}

function assertClean(all: string) {
  for (const s of KNOWN) for (const f of forms(s)) expect(all).not.toContain(f);
}

const bodies: [string, string, string][] = [
  [
    'form password grant',
    'application/x-www-form-urlencoded',
    `grant_type=password&username=u&password=${encodeURIComponent(PW)}&client_secret=${CS}`,
  ],
  [
    'JSON password field',
    'application/json',
    JSON.stringify({ username: 'u', password: PW, keyPassphrase: PASSPHRASE }),
  ],
  // Known secrets under innocuous names: only value-based redaction can catch these.
  [
    'JSON innocuous names',
    'application/json',
    JSON.stringify({ note: `pw ${PW}`, k: KEY, p: PASSPHRASE, c: CS }),
  ],
  [
    'form innocuous names',
    'application/x-www-form-urlencoded',
    `note=${encodeURIComponent(PW)}&k=${KEY}&c=${CS}&p=${PASSPHRASE}`,
  ],
];

describe('PR 805: passwords never reach telemetry', () => {
  for (const [name, ctype, body] of bodies) {
    it(`request and response previews: ${name}`, async () => {
      const lines: string[] = [];
      const events: any[] = [];
      const wrapped = wrapFetch(
        (async () =>
          new Response(body, {
            status: 400,
            headers: {
              'Content-Type': ctype === 'application/json' ? 'application/json' : 'text/plain',
            },
          })) as any,
        {
          hooks: { afterResponse: (e: any) => events.push(e) } as any,
          logger: sillyLogger(lines),
          mirrorToLog: true,
          knownSecrets: () => KNOWN,
        }
      );
      await wrapped('https://idp.test/token', {
        method: 'POST',
        body,
        headers: { 'content-type': ctype },
      });
      expect(lines.some((l) => l.includes('http.body'))).toBe(true);
      assertClean(lines.join('\n') + JSON.stringify(events));
    });

    it(`error events: ${name}`, async () => {
      const lines: string[] = [];
      const events: any[] = [];
      const support: string[] = [];
      const wrapped = wrapFetch(
        (async () => {
          throw new Error(`token request failed: ${body} password=${PW} "password":"${PW}"`);
        }) as any,
        {
          hooks: { requestError: (e: any) => events.push(e) } as any,
          logger: sillyLogger(lines),
          mirrorToLog: true,
          supportLogger: { log: (m: string) => support.push(m) } as any,
          knownSecrets: () => KNOWN,
        }
      );
      await expect(
        wrapped('https://idp.test/token', {
          method: 'POST',
          body,
          headers: { 'content-type': ctype },
        })
      ).rejects.toThrow();
      expect(events.length).toBe(1);
      assertClean(lines.join('\n') + JSON.stringify(events) + support.join('\n'));
    });
  }

  it('cuts credential-named members of unknown value from error text', () => {
    const other = 'unknown-pw-805';
    for (const t of [
      `password=${other}&x=1`,
      `"password":"${other}"`,
      `"passphrase": "${other}"`,
      `client_secret=${other}`,
      `{\\"password\\":\\"${other}\\"}`,
    ]) {
      expect(redactSecrets(t, [])).not.toContain(other);
    }
  });

  it('FormData entries: a known secret straddling the per-entry cap leaves no fragment', async () => {
    for (const s of KNOWN) {
      const lines: string[] = [];
      const fd = new FormData();
      // Place the secret so the 200-char per-entry cap falls inside it.
      fd.append('note', `${'x'.repeat(200 - Math.floor(s.length / 2))}${s}`);
      const wrapped = wrapFetch((async () => new Response('ok')) as any, {
        logger: sillyLogger(lines),
        mirrorToLog: true,
        knownSecrets: () => KNOWN,
      });
      await wrapped('https://idp.test/token', { method: 'POST', body: fd });
      const all = lines.join('\n');
      expect(all).toContain('http.body');
      expect(all).not.toContain(s.slice(0, Math.floor(s.length / 2)));
    }
  });
});
