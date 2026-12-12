import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createRedactor, REDACTED, TRUNCATED } from '../src/runtime/secretRedaction';

/**
 * #853: configuring a large secret (an mTLS private key) must not make ordinary log output
 * unreadable. The redactor's input cap is derived from the matcher's per-character work; it
 * must reflect the real work (not the secret's total size), and truncation must only drop a
 * tail that could be the start of a secret, not a whole secret's length.
 */
const keys: Array<[string, string]> = [
  ...[2048, 3072, 4096].map(
    (bits) =>
      [
        `RSA-${bits}`,
        generateKeyPairSync('rsa', {
          modulusLength: bits,
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
          publicKeyEncoding: { type: 'spki', format: 'pem' },
        }).privateKey,
      ] as [string, string]
  ),
  [
    'EC P-384',
    generateKeyPairSync('ec', {
      namedCurve: 'P-384',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey,
  ],
];

/** Largest input length returned unchanged (the effective cap). */
function capOf(redact: (s: string) => string): number {
  let lo = 0;
  let hi = 70_000;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (!redact('a'.repeat(m)).endsWith(TRUNCATED)) lo = m;
    else hi = m - 1;
  }
  return lo;
}

// Key generation and the cap search are CPU-bound; the timeout is a safety net for loaded
// runners, not a correctness signal (time bounds are asserted in the linear-time tests).
describe('redaction with a large configured secret (#853)', { timeout: 120_000 }, () => {
  const caps = new Map<string, number>();
  const cap = (pem: string, redact: (s: string) => string) => {
    let c = caps.get(pem);
    if (c === undefined) caps.set(pem, (c = capOf(redact)));
    return c;
  };

  it.each(keys)('%s: ordinary log lines up to 2 KiB pass through unchanged', (_, pem) => {
    const redact = createRedactor([pem]);
    expect(cap(pem, redact)).toBeGreaterThanOrEqual(2048);
    const line = `HTTP 503 from POST /v2/jobs/activation: ${'detail '.repeat(290)}`;
    expect(line.length).toBeGreaterThan(2000);
    expect(redact(line)).toBe(line);
  });

  it.each(keys)('%s: over-cap ordinary text keeps its head', (_, pem) => {
    const redact = createRedactor([pem]);
    const n = cap(pem, redact);
    const out = redact('z'.repeat(n + 1000));
    expect(out).toBe(`${'z'.repeat(n)}${TRUNCATED}`);
  });

  it.each(keys)('%s: a secret cut by truncation leaves no fragment', (_, pem) => {
    const redact = createRedactor([pem]);
    const n = cap(pem, redact);
    const body = pem.split('\n')[1];
    for (const keep of [1, 8, 40, 64, 65, 200]) {
      const text = `${'q'.repeat(n - keep)}${pem}${'q'.repeat(100)}`;
      const out = redact(text);
      expect(out.endsWith(TRUNCATED) || out === '').toBe(true);
      // No visible piece of the secret's prefix survives at the cut.
      const tail = out.slice(0, out.length - TRUNCATED.length).replace(/q+$/, '');
      expect(tail).toBe('');
      expect(out.includes(body.slice(0, 8))).toBe(false);
    }
    // A key that fits under the cap is replaced whole.
    if (pem.length + 4 <= n) expect(redact(`x ${pem} y`)).toBe(`x ${REDACTED} y`);
  });
});

describe('truncation boundary (#853 review)', () => {
  it('a short secret replaced inside the partial tail does not expose the long secret prefix', () => {
    const redact = createRedactor(['private-X-tail', 'X']);
    const c = capOf(redact);
    for (const lead of ['private-X', 'private-', 'private-X-ta', 'pX', 'private-XX']) {
      const out = redact(`${'a'.repeat(c - lead.length)}${lead}${'z'.repeat(100)}`);
      expect(out.endsWith(TRUNCATED)).toBe(true);
      expect(out).not.toContain('X');
      expect(out).not.toMatch(/p(r(i(v(a(t(e-?)?)?)?)?)?)?…/);
    }
  });

  it('a near miss at the cut keeps the text the secret can no longer continue', () => {
    const redact = createRedactor(['abcdefghij']);
    const c = capOf(redact);
    for (const lead of ['abcdefghi!', 'abc!', 'abcdefghi-', 'a!']) {
      const kept = `${'z'.repeat(c - lead.length)}${lead}`;
      const out = redact(`${kept}${'y'.repeat(100)}`);
      expect(out).toBe(kept + TRUNCATED);
    }
    // ...while a prefix genuinely in progress is still dropped.
    const kept = 'z'.repeat(c - 9);
    expect(redact(`${kept}abcdefghi${'j'.repeat(100)}`)).toBe(kept + TRUNCATED);
  });

  it('an encoded near miss that cannot encode the next character is not held open', () => {
    const redact = createRedactor(['abcX']);
    const c = capOf(redact);
    // `X` is `%58` / `\u0058`: these escape prefixes can never become it.
    // `%6` / `\\u006` may still start an escaped `a` (`%61`), so only that tail is dropped.
    for (const [lead, keep] of [
      ['abc%6', 'abc'],
      ['abc\\u006', 'abc'],
      ['abc%x', 'abc%x'],
      ['abc\\u1', 'abc\\u1'],
    ]) {
      const head = 'z'.repeat(c - lead.length);
      expect(redact(`${head}${lead}${'y'.repeat(100)}`)).toBe(head + keep + TRUNCATED);
    }
    // ...while escape prefixes that can still encode it drop the whole occurrence.
    for (const lead of ['abc%5', 'abc\\u005', 'abc\\U00', 'abc%']) {
      const kept = 'z'.repeat(c - lead.length);
      expect(redact(`${kept}${lead}${'y'.repeat(100)}`)).toBe(kept + TRUNCATED);
    }
  });

  it('an open suffix that only prefixes an internal character escape is kept', () => {
    // `%4` prefixes `%44` (`D`) but no form of the first character `a` (`%61`, base64 `Y…`).
    const redact = createRedactor(['aD']);
    const c = capOf(redact);
    for (const lead of ['%4', '%44', '\\u004']) {
      const head = 'z'.repeat(c - lead.length);
      expect(redact(`${head}${lead}${'y'.repeat(100)}`)).toBe(head + lead + TRUNCATED);
    }
  });

  it('redacts an unconfigured JSON client_secret whose closing quote falls past the cap', () => {
    const redact = createRedactor(['known-secret']);
    const c = capOf(redact);
    for (const value of ['UNREGISTERED', 'UNREG\\"ISTERED', 'UNREGISTERED\\']) {
      const prefix = `{"client_secret":"${value}`;
      const head = 'z'.repeat(c - prefix.length);
      const out = redact(`${head}${prefix}${'Q'.repeat(100)}"}`);
      expect(out.endsWith(TRUNCATED)).toBe(true);
      expect(out).not.toContain('UNREG');
      expect(out).toContain('"client_secret":"');
    }
  });
});
