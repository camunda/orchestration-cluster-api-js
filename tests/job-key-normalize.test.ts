import { describe, expect, it } from 'vitest';
import { normalizeJobKey } from '../src/runtime/jobLeaseRegistry';

describe('normalizeJobKey rejects non-key shapes', () => {
  it.each([{}, [], [1], { a: 1 }, true, Number.NaN, Infinity, '', '  ', null, undefined, () => 1])(
    'returns undefined for %p',
    (v) => expect(normalizeJobKey(v)).toBeUndefined()
  );
  it('accepts string, number and bigint keys', () => {
    expect(normalizeJobKey('2251799813685249')).toBe('2251799813685249');
    expect(normalizeJobKey(42)).toBe('42');
    expect(normalizeJobKey(2251799813685249n)).toBe('2251799813685249');
  });
});
