import { describe, expect, it } from 'vitest';
import { createInstrumentedRedactor, REDACTED, TRUNCATED } from '../src/runtime/secretRedaction';

/**
 * #937: at the truncation cap the cut must be exact. Text that is not (part of) an occurrence
 * still in progress at the cap is kept, a complete occurrence that ends within the cap keeps its
 * marker, and a cap that falls inside a surrogate pair never leaves half a character.
 *
 * Class-scoped: for every whole-string form of several secrets (raw, percent, JSON-escaped,
 * base64/base64url padded and unpadded), at every cap from the end of the form through the
 * following non-secret text, the output is exactly `prefix + REDACTED + kept tail`, where the
 * kept tail is the text after the form up to the cap, minus only a suffix that could still
 * begin a form of the secret.
 */
function forms(s: string): string[] {
  const b64 = Buffer.from(s, 'utf8').toString('base64');
  const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  return [
    ...new Set([
      s,
      encodeURIComponent(s),
      JSON.stringify(s).slice(1, -1),
      b64,
      b64.replace(/=+$/, ''),
      url,
      url.replace(/=+$/, ''),
    ]),
  ];
}

const SECRETS = ['XbXbcbX', 'baa😀', 'acXY', 'é"aYca', 's3cretValue', 'cbb"😀😀XY'];
const PREFIX = '~~ ';
const TAILS = [' tail ~ text', '~!(qrz) more', '😀😀é rest'];

/** Expected kept tail: the capped tail minus its shortest suffix that prefixes some form. */
function expectedTail(tail: string, all: string[]): string {
  for (let p = 0; p < tail.length; p++) {
    const rest = tail.slice(p);
    if (all.some((f) => f.length > rest.length && f.startsWith(rest))) return tail.slice(0, p);
  }
  return tail;
}

function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

describe('redaction: exact cut at the truncation cap (#937)', () => {
  for (const secret of SECRETS)
    for (const form of forms(secret))
      it(`keeps the marker and every non-secret character for ${JSON.stringify(form)}`, () => {
        const all = forms(secret);
        for (const tailText of TAILS) {
          const text = `${PREFIX}${form}${tailText} and more beyond the cap`;
          const start = PREFIX.length + form.length;
          for (let cap = start; cap <= start + tailText.length; cap++) {
            const { redact } = createInstrumentedRedactor([secret], cap);
            let capped = text.slice(0, cap);
            // A cap inside a surrogate pair cuts before the whole code point.
            const last = capped.charCodeAt(capped.length - 1);
            if (last >= 0xd800 && last <= 0xdbff) capped = capped.slice(0, -1);
            const tail = expectedTail(capped.slice(start), all);
            const out = redact(text);
            expect(out, `cap ${cap}`).toBe(`${PREFIX}${REDACTED}${tail}${TRUNCATED}`);
            expect(isWellFormed(out), `cap ${cap}`).toBe(true);
          }
        }
      });

  it('a secret ending exactly at the cap is replaced by the marker, not dropped', () => {
    const { redact } = createInstrumentedRedactor(['XbXbcbX'], 10);
    expect(redact('~~ XbXbcbX tail')).toBe(`~~ ${REDACTED}${TRUNCATED}`);
  });

  it('a secret followed by non-secret text past the cap keeps that text up to the cap', () => {
    const { redact } = createInstrumentedRedactor(['XbXbcbX'], 14);
    expect(redact('~~ XbXbcbX tail more')).toBe(`~~ ${REDACTED} tai${TRUNCATED}`);
  });

  it('a multibyte character split by the cap is dropped whole, the text before it kept', () => {
    const { redact } = createInstrumentedRedactor(['secret'], 15);
    // cap 15 falls between the surrogates of the first 😀.
    const out = redact('~~ secret ab z😀 tail');
    expect(out).toBe(`~~ ${REDACTED} ab z${TRUNCATED}`);
    expect(isWellFormed(out)).toBe(true);
  });
});
