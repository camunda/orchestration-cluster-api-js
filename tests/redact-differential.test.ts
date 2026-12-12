import { describe, expect, it } from 'vitest';
import {
  createInstrumentedRedactor,
  MAX_JSON_ESCAPE_DEPTH,
  MAX_MARKER_LENGTH,
  MAX_REDACT_INPUT,
  REDACT_WORK_BUDGET,
  REDACTED,
  TRUNCATED,
} from '../src/runtime/secretRedaction';

/**
 * Differential property test of the redaction security boundary (see the INVARIANTS block at
 * the top of src/runtime/secretRedaction.ts). The Aho-Corasick / ring-frontier redactor is
 * compared with a naive reference that, for every secret and every supported whole-string
 * encoding, finds all occurrences with indexOf, masks their union, and truncates at the cap
 * conservatively (cutting before any occurrence that crosses the cap).
 *
 * Deterministic: a seeded PRNG (mulberry32) drives generation, so a failure reproduces exactly
 * (the failing case's seed index is in the assertion message).
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Secret code points: ASCII, JSON-special, URL-special and multibyte (2-, 3- and 4-byte UTF-8,
// the last an astral surrogate pair). Filler uses characters that no form of any secret can
// contain (not in the secret alphabet, left as-is by every supported encoding, and not base64),
// so a filler character can never be part of, nor complete, a secret occurrence.
const SECRET_ALPHABET = [
  ...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  '"',
  '\\',
  '/',
  ' ',
  ':',
  '&',
  '=',
  '%',
  '+',
  'ü',
  '€',
  '😀',
  '\n',
];
const FILLER = [...'~!*()'];

/** Independent reference encodings (whole-string forms) of one secret. */
function referenceForms(s: string): string[] {
  const out = new Set<string>();
  const base = [s, encodeURIComponent(s), new URLSearchParams({ x: s }).toString().slice(2)];
  for (const b of base) {
    let cur = b;
    out.add(cur);
    for (let d = 0; d < MAX_JSON_ESCAPE_DEPTH; d++) {
      cur = JSON.stringify(cur).slice(1, -1);
      out.add(cur);
    }
  }
  const b64 = Buffer.from(s, 'utf8').toString('base64');
  const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  for (const f of [b64, b64.replace(/=+$/, ''), url, url.replace(/=+$/, '')]) out.add(f);
  for (const f of [...out]) {
    out.add(f.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()));
    out.add(f.replace(/%[0-9a-f]{2}/g, (x) => x.toUpperCase()));
  }
  return [...out].filter((f) => f.length > 0);
}

/** All [start, end) occurrences (overlapping ones too) of every form in `text`, via indexOf. */
function occurrences(text: string, forms: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const f of forms)
    for (let i = text.indexOf(f); i !== -1; i = text.indexOf(f, i + 1))
      spans.push([i, i + f.length]);
  return spans;
}

/** Reference: conservative cap cut, then the unmasked pieces of the kept text. */
function referenceKept(text: string, forms: readonly string[], cap: number): string[] {
  let cut = text.length;
  if (text.length > cap) {
    cut = cap;
    const all = occurrences(text, forms);
    for (let changed = true; changed; ) {
      changed = false;
      for (const [s, e] of all)
        if (s < cut && e > cut) {
          cut = s;
          changed = true;
        }
    }
  }
  const kept = text.slice(0, cut);
  const mask = new Uint8Array(kept.length);
  for (const [s, e] of occurrences(kept, forms)) mask.fill(1, s, e);
  const pieces: string[] = [];
  let cur = '';
  for (let i = 0; i < kept.length; i++) {
    if (mask[i]) {
      if (cur) pieces.push(cur);
      cur = '';
    } else cur += kept[i];
  }
  if (cur) pieces.push(cur);
  return pieces;
}

interface SecretSet {
  secrets: string[];
  forms: string[];
  redact: (text: string) => string;
  cap: number;
}

function makeSecretSet(rnd: () => number): SecretSet {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const word = (min: number, max: number) => {
    const n = min + Math.floor(rnd() * (max - min + 1));
    let w = '';
    for (let i = 0; i < n; i++) w += pick(SECRET_ALPHABET);
    return w;
  };
  for (;;) {
    const a = word(4, 12);
    const secrets = [a];
    const kind = rnd();
    if (kind < 0.3) {
      // Nested: the second secret lies inside the first (code-point aligned).
      const cps = [...a];
      const from = Math.floor(rnd() * (cps.length - 3));
      secrets.push(
        cps.slice(from, from + 4 + Math.floor(rnd() * (cps.length - from - 3))).join('')
      );
    } else if (kind < 0.6) {
      // Overlapping: the second secret starts with the first one's suffix.
      const cps = [...a];
      secrets.push(cps.slice(Math.floor(cps.length / 2)).join('') + word(2, 6));
    } else if (kind < 0.8) {
      secrets.push(word(4, 10));
    }
    const forms = [...new Set(secrets.flatMap(referenceForms))];
    // A form inside the redactor's own markers triggers the documented fail-closed fallback
    // (marker removal); that path is covered by redact-marker-substring.test.ts.
    const markers = `${REDACTED}${TRUNCATED}[***][secret removed]#`;
    if (secrets.some((s) => [...s].length < 4) || forms.some((f) => markers.includes(f))) continue;
    const { redact, inputCap } = createInstrumentedRedactor(secrets);
    return { secrets, forms, redact, cap: inputCap };
  }
}

function filler(rnd: () => number, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += FILLER[Math.floor(rnd() * FILLER.length)];
  return s;
}

/** Text of filler, whole forms, form fragments and adjacent/overlapping occurrences. */
function makeText(rnd: () => number, set: SecretSet): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  let t = '';
  const segs = 1 + Math.floor(rnd() * 6);
  for (let i = 0; i < segs; i++) {
    const r = rnd();
    if (r < 0.35) t += filler(rnd, 1 + Math.floor(rnd() * 8));
    else if (r < 0.75) t += pick(set.forms);
    else if (r < 0.9) {
      const f = pick(set.forms);
      t += f.slice(0, 1 + Math.floor(rnd() * (f.length - 1)));
    } else {
      // Two forms glued (the second may complete or extend the first).
      t += pick(set.forms) + pick(set.forms);
    }
  }
  return t;
}

function stripSuffix(out: string): { head: string; truncated: boolean } {
  return out.endsWith(TRUNCATED)
    ? { head: out.slice(0, -TRUNCATED.length), truncated: true }
    : { head: out, truncated: false };
}

function check(label: string, set: SecretSet, text: string, cutThrough: string[] = []): string {
  const out = set.redact(text);
  const { head } = stripSuffix(out);
  // (1) No form of any secret survives.
  for (const f of set.forms)
    if (out.includes(f))
      throw new Error(`${label}: form ${JSON.stringify(f)} survives in ${JSON.stringify(out)}`);
  // (1b) No prefix (>= 4 chars) of a form the cap cut through is left at the cut.
  for (const f of cutThrough)
    for (let l = 4; l < f.length; l++)
      if (head.endsWith(f.slice(0, l)))
        throw new Error(`${label}: cut prefix ${JSON.stringify(f.slice(0, l))} survives`);
  // (2) Never less redaction than the reference: every kept piece of the output is kept by the
  // reference too (lies inside one unmasked piece of the reference's kept text).
  const ref = referenceKept(text, set.forms, set.cap);
  for (const piece of head.split(REDACTED))
    if (piece && !ref.some((r) => r.includes(piece)))
      throw new Error(
        `${label}: output keeps ${JSON.stringify(piece)} that the reference masks (text ${JSON.stringify(text)}, out ${JSON.stringify(out)})`
      );
  return out;
}

const SEED = 0x853_928;

describe('redaction: differential property test against an indexOf reference', () => {
  it('10k generated cases: no leak, never less than the reference (overlap, nesting, multibyte)', () => {
    const rnd = mulberry32(SEED);
    let cases = 0;
    for (let s = 0; s < 100; s++) {
      const set = makeSecretSet(rnd);
      for (let t = 0; t < 100; t++) {
        check(`case ${s}/${t}`, set, makeText(rnd, set));
        cases++;
      }
    }
    expect(cases).toBeGreaterThanOrEqual(10_000);
  });
});

describe('redaction: differential property test at the truncation boundary', () => {
  it('2k generated cases straddling the cap (partial escapes, overlap, multibyte) leave no fragment', () => {
    const rnd = mulberry32(SEED ^ 0xc0ffee);
    let cases = 0;
    for (let s = 0; s < 20; s++) {
      const set = makeSecretSet(rnd);
      // The same redactor with a short cap (test hook), so the cut logic is exercised on short
      // inputs: thousands of cases instead of a handful of 64 KiB ones.
      const cap = 8 + Math.floor(rnd() * 120);
      {
        const { redact } = createInstrumentedRedactor(set.secrets, cap);
        {
          const capped: SecretSet = { ...set, redact, cap };
          for (let t = 0; t < 100; t++) {
            const f = set.forms[Math.floor(rnd() * set.forms.length)];
            if (f.length < 2) continue;
            // Cut the form anywhere: mid code point, mid `\uXXXX`, mid `%XX`, mid nested escape.
            const keep = 1 + Math.floor(rnd() * (f.length - 1));
            // Pure filler before the cut makes the prefix check (1b) exact; generated text before
            // it may itself end in a harmless form fragment, so there (2) is the check: nothing
            // past the reference's conservative cut may be kept.
            const pure = rnd() < 0.5;
            const before = pure ? filler(rnd, Math.max(0, cap - keep)) : makeText(rnd, set);
            const pad = filler(rnd, Math.max(0, cap - keep - before.length));
            const text = `${(before + pad).slice(0, Math.max(0, cap - keep))}${f}${rnd() < 0.5 ? makeText(rnd, set) : filler(rnd, 20)}`;
            const out = check(
              `straddle ${s}/${t} cap=${cap} keep=${keep}`,
              capped,
              text,
              pure ? [f] : []
            );
            expect(out.endsWith(TRUNCATED) || out === '' || out === REDACTED).toBe(true);
            cases++;
          }
        }
      }
    }
    expect(cases).toBeGreaterThanOrEqual(2_000);
  });

  it('a form straddling the real 64 KiB cap leaves no fragment', () => {
    const rnd = mulberry32(SEED ^ 0xbeef);
    const set = makeSecretSet(rnd);
    expect(set.cap).toBe(MAX_REDACT_INPUT);
    for (const f of set.forms.slice(0, 4)) {
      const keep = Math.max(1, f.length >> 1);
      const text = `${filler(rnd, set.cap - keep)}${f}${filler(rnd, 50)}`;
      check(`real cap keep=${keep}`, set, text, [f]);
    }
  });
});

describe('redaction: worst-case work bound', () => {
  it('many overlapping needles with adversarial near-miss input at the cap stay within the budget', () => {
    // Self-overlapping secrets (every prefix is a suffix of another), JSON- and %-heavy so each
    // text position completes many forms at once.
    const secrets: string[] = [];
    for (let k = 4; k <= 40; k++) secrets.push(`${'a'.repeat(k)}Z`);
    for (let k = 4; k <= 20; k++) secrets.push(`${'\\"/'.repeat(k)}Q`);
    for (let k = 4; k <= 12; k++) secrets.push(`${'ü'.repeat(k)}%`);
    const inputs = (cap: number) => [
      'a'.repeat(cap + 100),
      JSON.stringify('\\"/'.repeat(cap))
        .slice(1, -1)
        .slice(0, cap + 100),
      encodeURIComponent('ü'.repeat(cap)).slice(0, cap + 100),
      '\\u0061'.repeat(Math.ceil((cap + 100) / 6)),
    ];
    const inst = createInstrumentedRedactor(secrets);
    const t0 = performance.now();
    for (const text of inputs(inst.inputCap)) {
      const out = inst.redact(text);
      expect(out.length).toBeLessThanOrEqual(inst.inputCap + TRUNCATED.length);
    }
    const res = { ...inst, maxScanWork: inst.maxScanWork() };
    const elapsed = performance.now() - t0;
    // Documented bound: cap x costPerChar <= budget, and one scan does <= (cap + 1) x cost
    // (2x for the truncation scan, which also walks the frontier's written cells).
    expect(res.inputCap * res.costPerChar).toBeLessThanOrEqual(REDACT_WORK_BUDGET);
    expect(res.maxScanWork).toBeGreaterThan(0);
    expect(res.maxScanWork).toBeLessThanOrEqual(2 * (res.inputCap + 1) * res.costPerChar);
    expect(res.maxScanWork).toBeLessThanOrEqual(2 * (REDACT_WORK_BUDGET + res.costPerChar));
    // Safety net for loaded runners, not the correctness signal (the work counter above is).
    expect(elapsed).toBeLessThan(20_000);
  });

  it('collision and cleanup scans over replacement-expanded output stay within the output-length bound', () => {
    // Replacements longer than the secrets: every other character is a 1-character secret, so
    // the first pass's output is ~ (1 + marker) / 2 x the input. The collision check scans that
    // expanded output, which the documented bound covers via MAX_MARKER_LENGTH.
    expect(Math.max(...['[REDACTED]', '[***]', '[secret removed]', '#'].map((m) => m.length))).toBe(
      MAX_MARKER_LENGTH
    );
    for (const secrets of [['x'], ['R'], ['R', 'E', 'D', 'A', 'C', 'T', '[', ']']]) {
      const inst = createInstrumentedRedactor(secrets, 4000);
      const text = 'x.R.'.repeat(inst.inputCap / 4 + 10);
      const out = inst.redact(text);
      for (const s of secrets) expect(out).not.toContain(s);
      const work = inst.maxScanWork();
      expect(work).toBeLessThanOrEqual(
        2 * (MAX_MARKER_LENGTH * inst.inputCap + 1) * inst.costPerChar
      );
    }
    // The expanded scan really exceeds the input-length bound (so the output bound is needed).
    const inst = createInstrumentedRedactor(['x'], 4000);
    inst.redact('x.'.repeat(1990));
    expect(inst.maxScanWork()).toBeGreaterThan((inst.inputCap + 1) * inst.costPerChar);
    expect(inst.maxScanWork()).toBeLessThanOrEqual(
      (MAX_MARKER_LENGTH * inst.inputCap + 1) * inst.costPerChar
    );
  });

  it('frontier work stays within the counted bound for long secrets (only written cells are visited)', () => {
    // A long secret makes the ring row wide; a short all-backslash input must not trigger work
    // proportional to row width x depth.
    const secret = `${'\\'.repeat(3000)}Z`;
    for (const cap of [16, 200, 2000]) {
      const inst = createInstrumentedRedactor([secret], cap);
      const t0 = performance.now();
      const out = inst.redact('\\'.repeat(cap + 50));
      const elapsed = performance.now() - t0;
      expect(out).not.toContain('\\'.repeat(cap + 1));
      expect(inst.maxScanWork()).toBeLessThanOrEqual(2 * (inst.inputCap + 1) * inst.costPerChar);
      // Safety net for loaded runners, not the correctness signal (the work counter above is).
      expect(elapsed).toBeLessThan(10_000);
    }
  });
});
