import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/runtime/secretRedaction';

// Escape-aware matching must stay polynomial on near misses: ambiguous alternatives
// (literal vs short-escaped vs \uXXXX) for every escapable character class.
describe('redaction: escape matching does not backtrack exponentially', () => {
  it.each(['\\', '"', '/', '\n', '\t'])('near miss of 30 x %j finishes quickly', (ch) => {
    const secret = `${ch.repeat(30)}X`;
    const text = `${JSON.stringify(ch.repeat(30)).slice(1, -1).repeat(1)}${ch.repeat(30)}Y`;
    const t0 = Date.now();
    const out = redactSecrets(text, [secret]);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out).toBe(text);
  });

  it('still redacts mixed literal/escaped backslashes', () => {
    const out = redactSecrets('x a\\\\\\u005cb y', ['a\\\\b']);
    expect(out).toBe('x [REDACTED] y');
  });
});
