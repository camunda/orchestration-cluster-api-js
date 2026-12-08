import { describe, expect, it } from 'vitest';
import { splitPemCertificates, stripTrailingEquals } from '../src/runtime/linearText';

// The regexes these helpers replace (CodeQL js/polynomial-redos alerts 23, 24, 25).
const oldPem = (pem: string | undefined) =>
  pem?.match(/-----BEGIN (TRUSTED )?CERTIFICATE-----[\s\S]+?-----END \1CERTIFICATE-----/g) ?? [];
const oldStrip = (s: string) => s.replace(/=+$/, '');

const cert = (body: string, trusted = false) => {
  const t = trusted ? 'TRUSTED ' : '';
  return `-----BEGIN ${t}CERTIFICATE-----\n${body}\n-----END ${t}CERTIFICATE-----`;
};

describe('splitPemCertificates matches the previous regex', () => {
  const cases: Record<string, string | undefined> = {
    undefined: undefined,
    empty: '',
    'no PEM': 'hello world',
    single: cert('AAA'),
    bundle: `${cert('AAA')}\n${cert('BBB')}\n${cert('CCC')}\n`,
    trusted: cert('TTT', true),
    mixed: `junk\n${cert('AAA')}\n${cert('TTT', true)}\n${cert('BBB')}`,
    'incomplete trailing': `${cert('AAA')}\n-----BEGIN CERTIFICATE-----\nZZZ`,
    'trusted without end then plain': `-----BEGIN TRUSTED CERTIFICATE-----\nX\n${cert('AAA')}`,
    'mismatched end': '-----BEGIN TRUSTED CERTIFICATE-----\nX\n-----END CERTIFICATE-----',
    'empty body': '-----BEGIN CERTIFICATE----------END CERTIFICATE-----',
    'one char body': '-----BEGIN CERTIFICATE-----x-----END CERTIFICATE-----',
    'nested begin': `-----BEGIN CERTIFICATE-----\n${cert('A')}`,
    crlf: cert('A\r\nB').replace(/\n/g, '\r\n'),
  };
  for (const [name, input] of Object.entries(cases)) {
    it(name, () => {
      expect(splitPemCertificates(input)).toEqual(oldPem(input));
    });
  }
});

describe('stripTrailingEquals matches the previous regex', () => {
  for (const s of ['', '=', '===', 'abc', 'abc=', 'abc==', 'a=b', '=a', 'a=b==']) {
    it(JSON.stringify(s), () => expect(stripTrailingEquals(s)).toBe(oldStrip(s)));
  }
});

describe('adversarial inputs run in linear time', () => {
  it('PEM: 50,000 BEGIN markers', () => {
    const input = '-----BEGIN CERTIFICATE-----'.repeat(50_000);
    const t = performance.now();
    expect(splitPemCertificates(input)).toEqual([]);
    expect(performance.now() - t).toBeLessThan(200);
  });
  it('PEM: 50,000 TRUSTED BEGIN markers', () => {
    const input = '-----BEGIN TRUSTED CERTIFICATE-----'.repeat(50_000);
    const t = performance.now();
    expect(splitPemCertificates(input)).toEqual([]);
    expect(performance.now() - t).toBeLessThan(200);
  });
  it('PEM: 50,000 complete plain certs (no TRUSTED block)', () => {
    const input = '-----BEGIN CERTIFICATE-----x-----END CERTIFICATE-----'.repeat(50_000);
    const t = performance.now();
    expect(splitPemCertificates(input)).toHaveLength(50_000);
    expect(performance.now() - t).toBeLessThan(500);
  });
  it('PEM: 50,000 complete TRUSTED certs (no plain block)', () => {
    const input = '-----BEGIN TRUSTED CERTIFICATE-----x-----END TRUSTED CERTIFICATE-----'.repeat(
      50_000
    );
    const t = performance.now();
    expect(splitPemCertificates(input)).toHaveLength(50_000);
    expect(performance.now() - t).toBeLessThan(500);
  });
  it('padding: 100,000 "=" then a non-"=" character', () => {
    const input = `${'='.repeat(100_000)}x`;
    const t = performance.now();
    expect(stripTrailingEquals(input)).toBe(input);
    expect(performance.now() - t).toBeLessThan(200);
  });
});
