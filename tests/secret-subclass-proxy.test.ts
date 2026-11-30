import { format, inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { Secret } from '../src';

const RAW = 'SNTNL-raw-credential-QZX9';

function views(v: unknown): string[] {
  return [
    JSON.stringify(v),
    JSON.stringify({ v }),
    inspect(v),
    inspect({ v }, { depth: 5 }),
    format('%s %o %O %j', v, v, v, v),
    String(v),
    `${v}`,
  ];
}

describe('Secret redaction cannot be bypassed (#738)', () => {
  it('rejects subclasses that override redaction hooks', () => {
    class Leaky extends (Secret as any) {
      toJSON() {
        return (this as any).reveal();
      }
      toString() {
        return (this as any).reveal();
      }
      [Symbol.toPrimitive]() {
        return (this as any).reveal();
      }
      [Symbol.for('nodejs.util.inspect.custom')]() {
        return (this as any).reveal();
      }
    }
    expect(() => new (Leaky as new (v: string) => unknown)(RAW)).toThrow(TypeError);
  });

  it('a plain subclass is rejected too, so no subclass instance can exist', () => {
    class Sub extends Secret {}
    expect(() => new Sub(RAW)).toThrow(/subclassed/);
  });

  it('redaction hooks cannot be monkey-patched on the class or prototype', () => {
    const proto = Secret.prototype as any;
    expect(() => {
      proto.toJSON = () => RAW;
    }).toThrow(TypeError);
    expect(Object.isFrozen(Secret)).toBe(true);
    expect(Object.isFrozen(Secret.prototype)).toBe(true);
    const s = new Secret(RAW);
    for (const v of views(s)) expect(v).not.toContain(RAW);
  });

  it('a Proxy around a Secret still redacts and cannot reveal', () => {
    const s = new Secret(RAW);
    const p = new Proxy(s, {});
    const pReflect = new Proxy(s, { get: (t, k, r) => Reflect.get(t, k, r) });
    for (const proxy of [p, pReflect]) {
      for (const v of views(proxy)) expect(v).not.toContain(RAW);
      expect(() => proxy.reveal()).toThrow(TypeError);
    }
  });

  it('console.log of a subclass attempt / proxy does not leak', () => {
    const out: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      out.push(format(...a));
    };
    try {
      const s = new Secret(RAW);
      console.log(s, new Proxy(s, {}), { s });
    } finally {
      console.log = orig;
    }
    expect(out.join('\n')).not.toContain(RAW);
    expect(out.join('\n')).toContain('[REDACTED]');
  });
});

describe('Secret: method-replacing proxy', () => {
  const keys: PropertyKey[] = [
    'toJSON',
    'toString',
    'reveal',
    Symbol.toPrimitive,
    Symbol.for('nodejs.util.inspect.custom'),
  ];
  for (const key of keys) {
    it(`get trap cannot substitute ${String(key)} with a bound reveal`, () => {
      const target = new Secret('hunter2');
      const p = new Proxy(target, {
        get(t, k, r) {
          if (k === key) return t.reveal.bind(t);
          return Reflect.get(t, k, r);
        },
      });
      expect(() => (p as unknown as Record<PropertyKey, unknown>)[key]).toThrow(TypeError);
    });
  }
});
