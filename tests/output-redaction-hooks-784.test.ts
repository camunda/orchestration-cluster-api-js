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

describe('#804 review round 2: remaining output channels', () => {
  it('sanitizes data and accessors inherited from an Error subclass prototype', () => {
    class Inherit extends Error {}
    (Inherit.prototype as any).config = { password: SECRET };
    Object.defineProperty(Inherit.prototype, 'leaky', { get: () => SECRET, configurable: true });
    (Inherit.prototype as any)[Symbol('k')] = SECRET;
    const out = redactDeep(new Inherit('boom'), redact) as any;
    expect(inspect(out, { showHidden: true, depth: Infinity })).not.toContain(SECRET);
    expect(JSON.stringify(out.config)).not.toContain(SECRET);
    expect(String(out.leaky)).not.toContain(SECRET);
    expect(out).toBeInstanceOf(Inherit);
    expect(out.message).toBe('boom');
  });

  it('redacts logger scope and code metadata in both emission paths', () => {
    const events: any[] = [];
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'https://api.test',
        CAMUNDA_AUTH_STRATEGY: 'BASIC',
        CAMUNDA_BASIC_AUTH_USERNAME: 'u',
        CAMUNDA_BASIC_AUTH_PASSWORD: SECRET,
        CAMUNDA_SDK_LOG_LEVEL: 'trace',
      } as any,
      log: { level: 'trace', transport: (e: any) => void events.push(e) },
    } as any);
    const scoped = client.logger(SECRET);
    scoped.error('failed');
    scoped.scope(SECRET).warn('x');
    scoped.code('error', SECRET, 'failed');
    client.logger().code('error', `E-${SECRET}`, 'failed');
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('redacts configured secrets in the built-in file support log preamble', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-804-'));
    const file = path.join(dir, 'support.log');
    try {
      createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'https://api.test',
          CAMUNDA_AUTH_STRATEGY: 'OAUTH',
          CAMUNDA_CLIENT_ID: 'id',
          CAMUNDA_CLIENT_SECRET: SECRET,
          CAMUNDA_OAUTH_URL: `https://auth.test/${SECRET}/token`,
          CAMUNDA_TOKEN_AUDIENCE: `aud-${SECRET}`,
          CAMUNDA_SUPPORT_LOG_ENABLED: true,
          CAMUNDA_SUPPORT_LOG_FILE_PATH: file,
        } as any,
      });
      const text = fs.readFileSync(file, 'utf8');
      expect(text).toContain('Camunda Support Debugging');
      expect(text.split('Camunda Support Debugging')).toHaveLength(2);
      expect(text).not.toContain(SECRET);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('#804 review round 3: credential-bearing inherited keys', () => {
  const variants: Array<[string, (p: any) => void]> = [
    ['string data key', (p) => (p[SECRET] = 'safe')],
    ['symbol data key', (p) => (p[Symbol(SECRET)] = 'safe')],
    ['string method key', (p) => (p[SECRET] = () => 'safe')],
    ['string accessor key', (p) => Object.defineProperty(p, `x-${SECRET}`, { get: () => 1 })],
  ];
  for (const [name, plant] of variants) {
    it(`withholds an error whose prototype has a ${name} carrying a credential`, () => {
      class Keyed extends Error {}
      plant(Keyed.prototype);
      const out = redactDeep({ e: new Keyed('boom') }, redact);
      expect(inspect(out, { showHidden: true, depth: Infinity })).not.toContain(SECRET);
    });
  }
});

describe('#804 review round 5: constructor names', () => {
  it('withholds an Error whose subclass constructor name carries a credential', () => {
    const Named = { [SECRET]: class extends Error {} }[SECRET];
    const out = redactDeep({ e: new Named('boom') }, redact);
    expect(texts(out)).not.toContain(SECRET);
  });

  it('withholds an Error whose prototype Symbol.toStringTag carries a credential', () => {
    class Tagged extends Error {}
    Object.defineProperty(Tagged.prototype, Symbol.toStringTag, { value: SECRET });
    const out = redactDeep({ e: new Tagged('boom') }, redact);
    expect(texts(out)).not.toContain(SECRET);
  });
});
