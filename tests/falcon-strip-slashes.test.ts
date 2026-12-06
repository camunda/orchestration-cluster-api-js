import { describe, expect, it } from 'vitest';
import { restBase, stripTrailingSlashes } from '../src/runtime/falcon/selection';

describe('stripTrailingSlashes', () => {
  it('strips trailing slashes only', () => {
    expect(stripTrailingSlashes('http://h/a///')).toBe('http://h/a');
    expect(stripTrailingSlashes('///')).toBe('');
    expect(stripTrailingSlashes('http://h')).toBe('http://h');
    expect(restBase('http://h/v2//')).toBe('http://h');
  });
  it('is linear on many slashes not at the end', () => {
    const s = `${'/'.repeat(200_000)}x`;
    const t = Date.now();
    expect(stripTrailingSlashes(s)).toBe(s);
    expect(Date.now() - t).toBeLessThan(1000);
  });
});
