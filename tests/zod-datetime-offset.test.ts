import { describe, expect, it } from 'vitest';
import * as gen from '../src/gen/zod.gen';

/**
 * Regression guard for https://github.com/camunda/orchestration-cluster-api-js/issues/595
 *
 * Every generated `format: date-time` schema must accept RFC 3339 timestamps
 * with either a `Z` designator or a numeric UTC offset. Walks every exported
 * Zod schema and collects every ISO datetime leaf, so the whole class of
 * fields is covered, not one instance.
 */
type AnySchema = any;

function collectDateTimeSchemas(): AnySchema[] {
  const found = new Set<AnySchema>();
  const seen = new Set<unknown>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const zod = (node as AnySchema)._zod;
    if (zod?.def) {
      if (zod.def.type === 'string' && zod.def.format === 'datetime') found.add(node);
      visit(zod.def);
      return;
    }
    const values = Array.isArray(node) ? node : Object.values(node);
    for (const v of values) {
      if (typeof v === 'function') continue;
      visit(v);
    }
    // getters such as `shape` / lazy `getter`
    for (const key of ['shape', 'innerType', 'getter']) {
      try {
        const v = (node as AnySchema)[key];
        visit(typeof v === 'function' ? v() : v);
      } catch {
        /* ignore */
      }
    }
  };
  for (const v of Object.values(gen)) visit(v);
  return [...found];
}

describe('generated Zod date-time schemas (RFC 3339)', () => {
  const schemas = collectDateTimeSchemas();

  it('finds the generated date-time schemas', () => {
    expect(schemas.length).toBeGreaterThan(20);
  });

  it.each([
    '2026-11-10T10:00:00.000Z',
    '2026-11-10T10:00:00.000+01:00',
    '2026-11-10T10:00:00-05:30',
  ])('every date-time schema accepts %s', (ts) => {
    const rejecting = schemas.filter((s) => !s.safeParse(ts).success);
    expect(rejecting.length).toBe(0);
  });

  it('still rejects non-timestamps', () => {
    for (const s of schemas) expect(s.safeParse('not-a-date').success).toBe(false);
  });
});
