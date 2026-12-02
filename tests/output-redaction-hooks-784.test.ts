import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { createRedactor, redactDeep } from '../src/runtime/secretRedaction';
import type { SupportLogger } from '../src/runtime/supportLogger';

const SECRET = 'hooks-S3cretValue-784';
const redact = createRedactor([SECRET]);
const texts = (v: unknown) => {
  const out = [inspect(v, { depth: Infinity, showHidden: true })];
  try {
    out.push(JSON.stringify(v));
  } catch {
    /* circular */
  }
  return out.join('\n');
};

describe('#784 redactDeep special objects and inherited hooks', () => {
  it('withholds a RegExp whose source carries a credential and strips Date/RegExp own props', () => {
    const d = Object.assign(new Date(0), { leak: SECRET });
    const r = Object.assign(/ok/g, { leak: SECRET });
    const out = redactDeep({ pattern: new RegExp(SECRET), d, r }, redact) as any;
    expect(texts(out)).not.toContain(SECRET);
    expect(out.d.getTime()).toBe(0);
    expect(out.r.source).toBe('ok');
  });

  it('shadows prototype-defined toJSON and inspect hooks on Error subclasses', () => {
    class Leaky extends Error {
      toJSON() {
        return { SECRET };
      }
      [inspect.custom]() {
        return SECRET;
      }
    }
    const out = redactDeep({ e: new Leaky('boom') }, redact);
    expect(texts(out)).not.toContain(SECRET);
  });

  it('shadows inherited primitive-coercion hooks (toString, Symbol.toPrimitive) on Error subclasses', () => {
    class Coercing extends Error {
      toString() {
        return SECRET;
      }
      [Symbol.toPrimitive]() {
        return SECRET;
      }
    }
    const out = redactDeep(new Coercing('boom'), redact) as Error;
    expect(String(out)).not.toContain(SECRET);
    expect(`${out}`).not.toContain(SECRET);
    expect(out.toString()).toBe('Error: boom');
    expect(out).toBeInstanceOf(Coercing);
  });

  it('redacts symbol descriptions and withholds callables at the top level and nested', () => {
    const fn = Object.assign((a: unknown) => a, { [inspect.custom]: () => SECRET });
    for (const v of [Symbol(SECRET), fn, [Symbol(SECRET), fn], new Map([[fn, Symbol(SECRET)]])]) {
      const out = redactDeep(v, redact);
      expect(inspect(out, { depth: Infinity, showHidden: true })).not.toContain(SECRET);
      expect(
        String(
          Array.isArray(out) ? out.map(String) : typeof out === 'symbol' ? out.toString() : out
        )
      ).not.toContain(SECRET);
    }
    const safe = Symbol('ok');
    expect(redactDeep(safe, redact)).toBe(safe);
  });
});

describe('#784 client internals', () => {
  it('does not expose the redactor cache (and its bearer token) as a property', () => {
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'https://api.test',
        CAMUNDA_AUTH_STRATEGY: 'BASIC',
        CAMUNDA_BASIC_AUTH_USERNAME: 'u',
        CAMUNDA_BASIC_AUTH_PASSWORD: SECRET,
      } as any,
    });
    (client as any)._outputRedactor();
    expect(Object.getOwnPropertyNames(client)).not.toContain('_redactorCache');
    expect(inspect(client, { depth: 4, showHidden: true })).not.toContain(SECRET);
  });

  it('writes the preamble once per underlying support logger, including a replacement', () => {
    const lines = (l: string[]): SupportLogger => ({ log: (m) => void l.push(String(m)) });
    const a: string[] = [];
    const b: string[] = [];
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'https://api.test', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
      supportLogger: lines(a),
    } as any);
    client.emitSupportLogPreamble();
    const count = (l: string[]) => l.filter((x) => x.includes('Camunda Support Debugging')).length;
    expect(count(a)).toBe(1);
    client.configure({ supportLogger: lines(b) } as any);
    client.emitSupportLogPreamble();
    client.emitSupportLogPreamble();
    expect(count(b)).toBe(1);
  });
});
