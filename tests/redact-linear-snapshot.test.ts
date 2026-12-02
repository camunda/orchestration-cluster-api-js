import { describe, expect, it } from 'vitest';
import {
  createRedactor,
  MAX_REDACT_INPUT,
  REDACTED,
  redactSecrets,
  TRUNCATED,
} from '../src/runtime/secretRedaction';

describe('redaction: secret set is snapshotted once per redactor', () => {
  it('later mutation of the caller sources does not change what is redacted', () => {
    const sources: (string | undefined)[] = ['old-token-value'];
    const redact = createRedactor(sources);
    sources[0] = 'new-token-value';
    sources.push('other');
    expect(redact('a old-token-value b')).toBe(`a ${REDACTED} b`);
    expect(redact('a old-token-value b new-token-value')).toBe(`a ${REDACTED} b new-token-value`);
  });

  it('pairs are snapshotted too', () => {
    const pair: [string, string] = ['user', 'pa55word'];
    const redact = createRedactor([], [pair]);
    pair[1] = 'changed';
    expect(redact('x user:pa55word y')).toBe(`x ${REDACTED} y`);
  });
});

describe('redaction: unicode escapes via the shared variant table', () => {
  const secret = 'pä🔑s';
  const esc = (s: string, upper: boolean) =>
    [...s]
      .map((c) =>
        [...Array(c.length)]
          .map((_, i) => {
            const h = c.charCodeAt(i).toString(16).padStart(4, '0');
            return `\\u${upper ? h.toUpperCase() : h}`;
          })
          .join('')
      )
      .join('');
  it.each([
    ['lower hex', esc(secret, false)],
    ['upper hex', esc(secret, true)],
    ['mixed literal/escaped', `p${esc('ä', true)}${esc('🔑', false)}s`],
    ['surrogate half literal', `pä\\u${'🔑'.charCodeAt(0).toString(16).toUpperCase()}${'🔑'[1]}s`],
    ['mixed case within one escape', '\\u0070\\u00E4\\uD83D\\udd11\\u0073'],
  ])('%s', (_, form) => {
    expect(redactSecrets(`x ${form} y`, [secret])).toBe(`x ${REDACTED} y`);
  });
});

describe('redaction: linear-time matching', () => {
  it('near-miss input at the size cap finishes within a time bound', () => {
    const secret = `${'\\"/'.repeat(20)}Z`;
    const near = JSON.stringify('\\"/'.repeat(20)).slice(1, -1);
    const text = `${near}Y`
      .repeat(Math.ceil(MAX_REDACT_INPUT / (near.length + 1)))
      .slice(0, MAX_REDACT_INPUT);
    const t0 = performance.now();
    const out = redactSecrets(text, [secret, `${'a'.repeat(40)}b`]);
    expect(performance.now() - t0).toBeLessThan(5000);
    // Nothing to redact; the work budget may cap a costly secret set below MAX_REDACT_INPUT.
    if (out.endsWith(TRUNCATED)) {
      expect(text.startsWith(out.slice(0, -TRUNCATED.length))).toBe(true);
    } else expect(out).toBe(text);
  });

  it('inputs over the cap are truncated, and a secret split by the cut does not leak a prefix', () => {
    const secret = 'S3cretValueThatIsLong';
    const pad = 'x'.repeat(MAX_REDACT_INPUT - 10);
    const out = redactSecrets(`${pad}${secret}tail`, [secret]);
    expect(out.endsWith(TRUNCATED)).toBe(true);
    expect(out).not.toContain(secret.slice(0, 10));
    expect(out.length).toBeLessThanOrEqual(MAX_REDACT_INPUT + TRUNCATED.length);
  });

  it('the truncation suffix never reintroduces a secret, alone or joined to the head', () => {
    for (const secret of ['truncated', '…[truncated]', 'x…[trunc', ']']) {
      const out = redactSecrets('x'.repeat(MAX_REDACT_INPUT + 100), [secret]);
      expect(out).not.toContain(secret);
      const out2 = redactSecrets('truncated'.repeat(7282), [secret]);
      expect(out2).not.toContain(secret);
    }
  });
});
