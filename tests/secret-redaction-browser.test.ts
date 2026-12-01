import { describe, expect, it, vi } from 'vitest';

/**
 * Browser parity (#778): with Node's Buffer hidden, as in the browser bundle, the redactor must
 * still find every base64 encoding of a secret (it falls back to TextEncoder + btoa), and
 * AggregateError inner errors must still be redacted recursively.
 */
describe('secret redaction without Node globals', () => {
  const g = globalThis as any;
  const withoutBuffer = <R>(f: () => R): R => {
    const d = Object.getOwnPropertyDescriptor(g, 'Buffer');
    Object.defineProperty(g, 'Buffer', { value: undefined, configurable: true, writable: true });
    try {
      return f();
    } finally {
      if (d) Object.defineProperty(g, 'Buffer', d);
    }
  };
  const load = async () => {
    void [TextEncoder, TextDecoder, URLSearchParams];
    vi.resetModules();
    return import('../src/runtime/secretRedaction');
  };
  // Non-ASCII so the UTF-8 path is exercised; its base64 has '+', '/' and '=' padding so all four
  // base64 forms differ; '"' and '\\' make the JSON form differ from the raw one.
  const secret = 'p"w\\ÿä~ä';
  const b64 = Buffer.from(secret, 'utf8').toString('base64');
  const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  const basic = Buffer.from(`user:${secret}`, 'utf8').toString('base64');
  const variants: Record<string, string> = {
    base64: b64,
    'base64 unpadded': b64.replace(/=+$/, ''),
    base64url: url,
    'base64url unpadded': url.replace(/=+$/, ''),
    'Basic header': `Basic ${basic}`,
    raw: secret,
    percent: encodeURIComponent(secret),
    json: JSON.stringify(secret),
  };

  it('uses a fixture whose encoded forms are all distinct', () => {
    expect(b64).toMatch(/\+/);
    expect(b64).toMatch(/\//);
    expect(b64).toMatch(/=$/);
    expect(new Set(Object.values(variants)).size).toBe(Object.keys(variants).length);
    expect(variants.json.slice(1, -1)).not.toBe(secret);
  });

  for (const [name, form] of Object.entries(variants)) {
    it(`redacts the ${name} form`, async () => {
      const m = await load();
      const out = withoutBuffer(() =>
        m.createRedactor([secret], [['user', secret]])(`before ${form} after`)
      );
      expect(typeof Buffer).toBe('function');
      expect(out).not.toContain(form.replace(/^Basic /, ''));
      expect(out).toContain(m.REDACTED);
    });
  }

  it('redacts AggregateError inner errors recursively, keeping structure', async () => {
    const m = await load();
    const inner = new TypeError(`inner ${b64}`, { cause: new Error(`deep ${secret}`) });
    const agg = new AggregateError([inner, new Error('ok')], `agg ${secret}`);
    const out = withoutBuffer(() =>
      m.redactDeep(agg, m.createRedactor([secret]))
    ) as AggregateError;
    expect(out).toBeInstanceOf(AggregateError);
    expect(out).not.toBe(agg);
    expect(out.message).toBe(`agg ${m.REDACTED}`);
    expect(out.errors[0]).toBeInstanceOf(TypeError);
    expect(out.errors[0].message).toBe(`inner ${m.REDACTED}`);
    expect((out.errors[0].cause as Error).message).toBe(`deep ${m.REDACTED}`);
    expect(out.errors[1].message).toBe('ok');
    expect(Object.keys(out)).not.toContain('errors');
    expect(agg.message).toBe(`agg ${secret}`);
  });

  it('fully redacts every encoded form of overlapping secrets (prefix and substring)', async () => {
    const m = await load();
    const long = `${secret}-suffix~ü`;
    const mid = 'w\\ÿä'; // substring of `secret`
    const secrets = [secret, long, mid];
    const forms = (s: string) => {
      const b = Buffer.from(s, 'utf8').toString('base64');
      const u = b.replace(/\+/g, '-').replace(/\//g, '_');
      return [
        b,
        b.replace(/=+$/, ''),
        u,
        u.replace(/=+$/, ''),
        s,
        encodeURIComponent(s),
        JSON.stringify(s).slice(1, -1),
        Buffer.from(`user:${s}`, 'utf8').toString('base64'),
      ];
    };
    const redact = withoutBuffer(() =>
      m.createRedactor(
        secrets,
        secrets.map((s) => ['user', s] as [string, string])
      )
    );
    for (const s of secrets) {
      for (const form of forms(s)) {
        const out = withoutBuffer(() => redact(`before ${form} after`));
        expect(out).toBe(`before ${m.REDACTED} after`);
        for (const other of secrets) expect(out).not.toContain(other);
      }
    }
  });
});
