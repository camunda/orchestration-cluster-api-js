import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs build script without type declarations
import { stripSourcemapContent } from '../scripts/strip-sourcemap-content.mjs';

// Issue #146: published sourcemaps must not embed the original source
// (sourcesContent), but must keep mappings/sources so stack traces still resolve.
describe('strip-sourcemap-content', () => {
  it('removes sourcesContent from every .map (nested) and keeps mappings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strip-map-'));
    mkdirSync(join(dir, 'fn'));
    const map = {
      version: 3,
      sources: ['../src/a.ts'],
      sourcesContent: ['x'.repeat(1000)],
      mappings: 'AAAA',
      names: [],
    };
    for (const f of ['index.js.map', 'index.cjs.map', 'fn/index.cjs.map']) {
      writeFileSync(join(dir, f), JSON.stringify(map));
    }
    writeFileSync(join(dir, 'index.js'), 'const sourcesContent = 1;');
    const r = stripSourcemapContent(dir);
    expect(r.files).toBe(3);
    expect(r.saved).toBeGreaterThan(3000);
    for (const f of ['index.js.map', 'index.cjs.map', 'fn/index.cjs.map']) {
      const out = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      expect(out.sourcesContent).toBeUndefined();
      expect(out.mappings).toBe('AAAA');
      expect(out.sources).toEqual(['../src/a.ts']);
    }
    expect(readFileSync(join(dir, 'index.js'), 'utf8')).toBe('const sourcesContent = 1;');
    // idempotent
    expect(stripSourcemapContent(dir).files).toBe(0);
  });
});
