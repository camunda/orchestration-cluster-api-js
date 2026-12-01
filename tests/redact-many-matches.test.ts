import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/runtime/secretRedaction';

// Redaction must not hit the JS argument limit (no spreading unbounded match lists).
describe('redaction: very many matches', () => {
  it.each([
    ['literal', 'ab'],
    ['escaped', '"'],
  ])('redacts 300k %s occurrences without RangeError', (_k, secret) => {
    const unit = secret === '"' ? '\\" ' : `${secret} `;
    const text = unit.repeat(300_000);
    const out = redactSecrets(text, [secret]);
    expect(out).not.toContain(unit);
    expect(out.startsWith('[REDACTED] ')).toBe(true);
  });
});
