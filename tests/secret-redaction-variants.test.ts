import { describe, expect, it } from 'vitest';
import { createSecretRedactor, REDACTED, secretEncodings } from '../src/runtime/secretRedaction';

/**
 * Every encoded variant of a configured secret is built and cut (#762), and overlapping
 * secrets leave no recoverable fragment.
 */

// Chosen so each encoding differs: base64 has `+`, `/` and padding; `!'()*` differ between
// encodeURIComponent and strict percent-encoding; `"`, `\` and `/` exercise JSON escaping.
const SECRET = 's3cr\u00e9t>?~!\'()*"\\/x';
const b64 = Buffer.from(SECRET, 'utf8').toString('base64');
const b64url = b64.replace(/\+/g, '-').replace(/\//g, '_');
const strictPct = encodeURIComponent(SECRET).replace(
  /[!'()*]/g,
  (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
);

const variants: Record<string, string> = {
  raw: SECRET,
  encodeURIComponent: encodeURIComponent(SECRET),
  'percent upper': strictPct,
  'percent lower': strictPct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  form: new URLSearchParams({ x: SECRET }).toString().slice(2),
  'base64 padded': b64,
  'base64 unpadded': b64.replace(/=+$/, ''),
  'base64url padded': b64url,
  'base64url unpadded': b64url.replace(/=+$/, ''),
  'json escaped': JSON.stringify(SECRET).slice(1, -1),
  'json escaped slash': JSON.stringify(SECRET).slice(1, -1).replace(/\//g, '\\/'),
  'json double escaped': JSON.stringify(JSON.stringify(SECRET)).slice(3, -3),
};

describe('secret redaction variants', () => {
  it('fixture produces padded base64 with + and /', () => {
    expect(b64).toMatch(/=$/);
    expect(b64 + b64url).toMatch(/[+/]/);
  });

  for (const [name, form] of Object.entries(variants)) {
    it(`cuts the ${name} variant`, () => {
      const r = createSecretRedactor([SECRET]);
      const out = r.string(`before ${form} after`);
      expect(out).toBe(`before ${REDACTED} after`);
    });
  }

  it('secretEncodings lists base64url padded and strict percent forms in both hex cases', () => {
    const enc = secretEncodings(SECRET);
    expect(enc).toContain(b64url);
    expect(enc).toContain(strictPct);
    expect(enc).toContain(strictPct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  });

  it('cuts overlapping secrets as one region, leaving no fragment', () => {
    const a = 'alpha-OVERLAP';
    const b = 'OVERLAP-omega';
    const r = createSecretRedactor([a, b]);
    const out = r.string('x alpha-OVERLAP-omega y');
    expect(out).toBe(`x ${REDACTED} y`);
    for (const frag of ['alpha', 'omega', 'OVERLAP']) expect(out).not.toContain(frag);
  });

  it('cuts a secret contained in another secret wholly', () => {
    const r = createSecretRedactor(['inner', 'outer-inner-outer']);
    expect(r.string('[outer-inner-outer]')).toBe(`[${REDACTED}]`);
  });

  it('repeats until stable: a secret formed across a cut is also removed', () => {
    // Cutting `mid` joins `ab` + marker; a nested re-appearance is cut on the next pass.
    const r = createSecretRedactor(['mid', 'TOKEN']);
    const out = r.string('TOmidKEN TOKEN');
    expect(out).not.toContain('TOKEN');
    expect(out).not.toContain('mid');
  });

  it('fails closed when no fixpoint exists (secret inside the marker)', () => {
    const r = createSecretRedactor(['REDACTED']);
    expect(r.string('x REDACTED y')).not.toContain('x REDACTED y');
    expect(r.string('x REDACTED y')).toBe(REDACTED);
  });
});
