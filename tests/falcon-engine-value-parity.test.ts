import { describe, expect, it } from 'vitest';
import { toEngineValue } from '../src/runtime/falcon/transport';

/**
 * Issue #1093: Falcon's `toEngineValue` must never send a value that differs from what REST
 * sends (`JSON.stringify`). For every input it either returns the UNMAPPED fallback (the
 * command goes over REST, intact) or an engine `Value` that decodes to
 * `JSON.parse(JSON.stringify(input))`.
 */

/** Decode the engine's externally tagged `Value` back to plain JSON. */
function decode(v: unknown): unknown {
  if (v === 'Null') return null;
  if (v === null || typeof v !== 'object') throw new Error(`not an engine Value: ${String(v)}`);
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length !== 1) throw new Error('engine Value must have exactly one tag');
  const [tag, inner] = entries[0];
  switch (tag) {
    case 'Bool':
      if (typeof inner !== 'boolean') throw new Error('Bool');
      return inner;
    case 'Str':
      if (typeof inner !== 'string') throw new Error('Str');
      return inner;
    case 'Int':
      if (!Number.isSafeInteger(inner)) throw new Error('Int');
      return inner;
    case 'Double':
      if (typeof inner !== 'number' || !Number.isFinite(inner)) throw new Error('Double');
      return inner;
    case 'List':
      if (!Array.isArray(inner)) throw new Error('List');
      return inner.map(decode);
    case 'Map': {
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(inner as Record<string, unknown>)) {
        Object.defineProperty(out, k, {
          value: decode(item),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    default:
      throw new Error(`unknown engine Value tag ${tag}`);
  }
}

/** The parity property. The frame crosses the wire as JSON, so model that too. */
function assertParity(input: unknown, label: string) {
  const mapped = toEngineValue(input);
  if (typeof mapped === 'symbol') return 'fallback';
  const rest = JSON.parse(JSON.stringify(input));
  const falcon = decode(JSON.parse(JSON.stringify(mapped)));
  expect(falcon, label).toStrictEqual(rest);
  return 'mapped';
}

class Point {
  constructor(
    public x: number,
    public y: number
  ) {}
}
class WithToJSON {
  toJSON() {
    return 'custom';
  }
}
const sparse: unknown[] = [1];
sparse[3] = 2;
const arrayWithToJSON = Object.assign([1, 2], { toJSON: () => 'arr' });
class MyArray extends Array<number> {}
const inheritedToJSON = Object.create({ toJSON: () => 'inherited' });
inheritedToJSON.a = 1;
const nullProto = Object.assign(Object.create(null), { a: 1, b: [true] });
const protoKey = JSON.parse('{"__proto__": {"x": 1}}');
const withSymbol = { a: 1, [Symbol('s')]: 2 };
const nonEnumerable = Object.defineProperty({ a: 1 }, 'hidden', { value: 2, enumerable: false });
const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;

const cases: Array<[string, unknown]> = [
  ['null', null],
  ['true', true],
  ['string', 'héllo'],
  ['empty string', ''],
  ['int', 42],
  ['negative int', -7],
  ['-0', -0],
  ['double', 2.5],
  ['tiny double', 5e-324],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['unsafe int', 2 ** 53],
  ['Number.MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER],
  ['Number.MAX_VALUE', Number.MAX_VALUE],
  ['undefined', undefined],
  ['function', () => 1],
  ['symbol', Symbol('x')],
  ['Date', new Date(0)],
  ['class instance', new Point(1, 2)],
  ['object with toJSON', { toJSON: () => 'y' }],
  ['class with toJSON', new WithToJSON()],
  ['inherited toJSON', inheritedToJSON],
  ['Map', new Map([['a', 1]])],
  ['Set', new Set([1])],
  ['boxed number', Object(1)],
  ['boxed string', Object('s')],
  ['boxed boolean', Object(false)],
  ['RegExp', /x/],
  ['Error', new Error('e')],
  ['typed array', new Uint8Array([1, 2])],
  ['sparse array', sparse],
  ['array with toJSON', arrayWithToJSON],
  ['Array subclass', MyArray.from([1, 2])],
  ['array of undefined', [undefined]],
  ['array of function', [() => 1]],
  ['object with undefined value', { a: undefined }],
  ['object with function value', { a: () => 1 }],
  ['null-prototype object', nullProto],
  ['__proto__ own key', protoKey],
  ['symbol key', withSymbol],
  ['non-enumerable key', nonEnumerable],
  ['cyclic object', cyclic],
  [
    'shared (non-cyclic) reference',
    (() => {
      const s = { v: 1 };
      return { a: s, b: [s, s] };
    })(),
  ],
  ['nested plain', { a: [null, true, 2, 2.5, 'x', { b: [[-0]] }], c: {} }],
  ['nested Date', { a: [{ at: new Date(0) }] }],
  ['nested -0 in list', [-0, 0]],
];

describe('Falcon toEngineValue vs REST JSON.stringify parity (#1093)', () => {
  it.each(cases)('%s: UNMAPPED fallback or a value equal to the REST JSON', (label, input) => {
    expect(() => assertParity(input, label)).not.toThrow();
  });

  it('maps the plain shapes (the parity check is not vacuous)', () => {
    for (const label of [
      'null',
      'int',
      '-0',
      'double',
      'nested plain',
      'null-prototype object',
      '__proto__ own key',
      'shared (non-cyclic) reference',
    ]) {
      const input = cases.find(([l]) => l === label)?.[1];
      expect(assertParity(input, label), label).toBe('mapped');
    }
  });

  it('holds for seeded random values mixing plain and exotic shapes', () => {
    // Deterministic PRNG (mulberry32): the same inputs on every run.
    let seed = 0x1093;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
    const leaf = (): unknown =>
      pick<() => unknown>([
        () => null,
        () => rand() < 0.5,
        () => Math.floor(rand() * 2000) - 1000,
        () => rand() * 10 - 5,
        () => -0,
        () => pick(['', 'a', 'ü', '"q"', '\n']),
        () => pick([Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]),
        () =>
          pick<unknown>([new Date(0), new Map(), new Set(), Object(1), undefined, new Point(0, 0)]),
      ])();
    const gen = (depth: number): unknown => {
      if (depth <= 0 || rand() < 0.3) return leaf();
      const n = Math.floor(rand() * 4);
      if (rand() < 0.5) {
        const arr = Array.from({ length: n }, () => gen(depth - 1));
        if (rand() < 0.05) arr.length += 1; // a trailing hole
        return arr;
      }
      const o: Record<string, unknown> = rand() < 0.1 ? Object.create(null) : {};
      for (let i = 0; i < n; i++)
        o[pick(['a', 'b', 'c', '__proto__', 'toString'])] = gen(depth - 1);
      return o;
    };
    let mapped = 0;
    for (let i = 0; i < 2000; i++) {
      const input = gen(4);
      if (assertParity(input, `random #${i}`) === 'mapped') mapped++;
    }
    expect(mapped).toBeGreaterThan(100);
  });
});
