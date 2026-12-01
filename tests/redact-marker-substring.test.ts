import { describe, expect, it } from 'vitest';
import { REDACTED, redactSecrets } from '../src/runtime/secretRedaction';

describe('redactSecrets with secrets that are substrings of the marker', () => {
  for (const secret of ['E', 'D', 'RED', 'ACT', '[', 'REDACTED', '[REDACTED]']) {
    it(`never leaks or grows output for secret ${JSON.stringify(secret)}`, () => {
      const r = (t: string) => redactSecrets(t, [secret]);
      const out = r(`x ${secret} y`);
      expect(out).not.toContain(secret);
      expect(out.length).toBeLessThanOrEqual(`x ${REDACTED} y`.length + 10);
      const big = r(secret.repeat(1000));
      expect(big.length).toBeLessThanOrEqual(REDACTED.length + 10);
      expect(r(out)).toBe(out);
    });
  }
  it('uses the standard marker when it does not collide', () => {
    expect(redactSecrets('a hunter2 b', ['hunter2'])).toBe(`a ${REDACTED} b`);
  });
  it('still redacts overlapping secrets longest first', () => {
    const r = (t: string) => redactSecrets(t, ['abc', 'abcdef']);
    expect(r('Zabcdef abc')).toBe(`Z${REDACTED} ${REDACTED}`);
  });
  it('merges overlapping secrets at different offsets', () => {
    expect(redactSecrets('abcdef', ['abcd', 'bcdef'])).toBe(REDACTED);
    expect(redactSecrets('xabcdefx', ['bcdef', 'abcd'])).toBe(`x${REDACTED}x`);
  });
  it('matches percent escapes case-insensitively, literal chars case-sensitively', () => {
    const r = (t: string) => redactSecrets(t, ['a+/b-secret-762']);
    expect(r('v=a%2b%2fb-secret-762')).toBe(`v=${REDACTED}`);
    expect(r('v=a%2B%2fb-secret-762')).toBe(`v=${REDACTED}`);
    expect(r('v=A%2B%2FB-SECRET-762')).toBe('v=A%2B%2FB-SECRET-762');
  });
});
