import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/runtime/secretRedaction';

describe('redaction: unicode escapes and marker boundaries', () => {
  it.each([
    ['ü€', 'x \\u00fc\\u20ac y'],
    ['ü€', 'x \\u00FC\\u20AC y'],
    ['ü€', 'x ü\\u20ac y'],
    ['abc', 'x \\u0061b\\u0063 y'],
    ['a"b', 'x a\\u0022b y'],
    ['😀k', 'x \\ud83d\\ude00k y'],
  ])('redacts %s escaped as %s', (secret, text) => {
    const out = redactSecrets(text, [secret]);
    expect(out).toBe('x [REDACTED] y');
  });

  it.each([
    [['[REDACTED]x'], '[REDACTED]xx'],
    [['x[REDACTED]'], 'xx[REDACTED]'],
    [['pass[RE'], 'passpass[RE'],
    [['DACTED]z'], 'DACTED]zz'],
  ])('never recreates %j from %s', (secrets, text) => {
    const r = (t: string) => redactSecrets(t, secrets);
    const out = r(text);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(r(out)).toBe(out);
  });
});
