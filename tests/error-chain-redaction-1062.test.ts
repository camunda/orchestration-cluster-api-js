import { describe, expect, it } from 'vitest';
import { redactErrorChain } from '../src/runtime/errorChainRedaction';
import { REDACTED } from '../src/runtime/secretRedaction';

const SECRET = 's3cr3t-value-xyz';
const r = (t: string) => t.split(SECRET).join(REDACTED);
const leaks = (v: unknown, seen = new Set<unknown>()): boolean => {
  if (typeof v === 'string') return v.includes(SECRET);
  if (!v || typeof v !== 'object' || seen.has(v)) return false;
  seen.add(v);
  const o: any = v;
  for (const k of ['message', 'stack', 'name', 'code']) if (leaks(o[k], seen)) return true;
  if (leaks(o.cause, seen)) return true;
  if (Array.isArray(o.errors) && o.errors.some((x: unknown) => leaks(x, seen))) return true;
  return Reflect.ownKeys(o).some((k) => leaks(o[k], seen));
};

describe('redactErrorChain (#1062)', () => {
  it('redacts a plain error in place', () => {
    const e: any = new Error(`boom ${SECRET}`);
    e.code = `E_${SECRET}`;
    e.status = 401;
    const out: any = redactErrorChain(e, r);
    expect(out).toBe(e);
    expect(leaks(out)).toBe(false);
    expect(out.status).toBe(401);
  });

  it('replaces a frozen error with a sanitized copy keeping name/code', () => {
    const e: any = new TypeError(`bad ${SECRET}`);
    e.code = 'ECONNRESET';
    Object.freeze(e);
    const out: any = redactErrorChain(e, r);
    expect(out).not.toBe(e);
    expect(out).toBeInstanceOf(Error);
    expect(out.name).toBe('TypeError');
    expect(out.code).toBe('ECONNRESET');
    expect(leaks(out)).toBe(false);
  });

  it('redacts string and non-Error causes', () => {
    const s: any = new Error('outer', { cause: `inner ${SECRET}` });
    expect(leaks(redactErrorChain(s, r))).toBe(false);
    const o: any = new Error('outer', { cause: { detail: `x ${SECRET}` } });
    expect(leaks(redactErrorChain(o, r))).toBe(false);
    expect(redactErrorChain(`top ${SECRET}`, r)).toBe(`top ${REDACTED}`);
    expect(redactErrorChain(42, r)).toBe(42);
  });

  it('sanitizes AggregateError members recursively and keeps them', () => {
    const agg = new AggregateError([new Error(`a ${SECRET}`), `b ${SECRET}`], 'many');
    const out: any = redactErrorChain(agg, r);
    expect(out.errors).toHaveLength(2);
    expect(leaks(out)).toBe(false);
  });

  it('handles nested frozen causes', () => {
    const inner = Object.freeze(new Error(`deep ${SECRET}`));
    const mid = Object.freeze(new Error('mid', { cause: inner }));
    const out: any = redactErrorChain(new Error('top', { cause: mid }), r);
    expect(leaks(out)).toBe(false);
    expect(out.cause.cause.message).toBe(`deep ${REDACTED}`);
  });

  it('terminates on cycles without leaking', () => {
    const a: any = new Error(`a ${SECRET}`);
    const b: any = new Error(`b ${SECRET}`, { cause: a });
    a.cause = b;
    const out = redactErrorChain(a, r);
    expect(leaks(out)).toBe(false);
  });

  it('copies user-defined subclasses with serialization hooks', () => {
    class MyErr extends Error {
      toJSON() {
        return SECRET;
      }
    }
    const out: any = redactErrorChain(new MyErr(`m ${SECRET}`), r);
    expect(out).not.toBeInstanceOf(MyErr);
    expect(leaks(out)).toBe(false);
  });
});
