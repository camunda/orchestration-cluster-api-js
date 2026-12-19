import { describe, expect, it } from 'vitest';
import { mapJobResult, toEngineValue } from '../src/runtime/falcon/transport';

/** An array whose iterator lies: JSON.stringify (REST) reads indices, never the iterator. */
const lying = <T>(items: T[], fake: T[]): T[] => {
  const a = [...items];
  Object.defineProperty(a, Symbol.iterator, { value: () => fake[Symbol.iterator]() });
  return a;
};

describe('Falcon mapping reads arrays by index, as REST JSON does', () => {
  it('toEngineValue: a list value', () => {
    const v = lying([1], [2]);
    expect(JSON.parse(JSON.stringify(v))).toEqual([1]);
    expect(toEngineValue(v)).toEqual({ List: [{ Int: 1 }] });
  });
  it('mapJobResult: activateElements', () => {
    const r: any = mapJobResult({
      type: 'adHocSubProcess',
      activateElements: lying([{ elementId: 'a' }], [{ elementId: 'evil' }]),
    });
    expect(JSON.stringify(r)).toContain('"a"');
    expect(JSON.stringify(r)).not.toContain('evil');
  });
  it('mapJobResult: candidateUsers / candidateGroups', () => {
    for (const key of ['candidateUsers', 'candidateGroups']) {
      const r: any = mapJobResult({
        type: 'userTask',
        corrections: { [key]: lying(['u1', 1 as unknown as string], ['u1', 'u2']) },
      });
      // The real (indexed) contents hold a non-string: rejected, REST validates it.
      expect(typeof r).toBe('symbol');
      const ok: any = mapJobResult({
        type: 'userTask',
        corrections: { [key]: lying(['u1'], ['evil']) },
      });
      expect(JSON.stringify(ok)).toContain('u1');
      expect(JSON.stringify(ok)).not.toContain('evil');
    }
  });
});
