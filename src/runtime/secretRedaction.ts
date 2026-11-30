/**
 * Redaction of known secret values from foreign text (error messages, names, codes, logs).
 *
 * Shared by the token-request boundary (`auth.ts`) and HTTP telemetry (`telemetry.ts`), so a
 * secret is recognised in the same encodings everywhere. Each configured secret is replaced
 * wherever it appears: raw, form-encoded, percent-encoded (either hex case), repeatedly
 * JSON-escaped, base64 and base64url, `\\uXXXX` escapes (surrogate pairs too), percent-encoded
 * UTF-8, `+` for space, partially encoded and mixed forms (and the `user:password` pair of a
 * Basic `Authorization` header). Overlapping matches are merged into one span, and the output
 * is re-validated so a marker can never combine with neighbouring text into a secret.
 *
 * Platform-neutral (`TextEncoder`, `btoa`/`Buffer`, `URLSearchParams`, `JSON`), so the browser
 * build gives the same guarantee as Node. Never throws for any input string.
 */

export const REDACTED = '[REDACTED]';

/**
 * How many layers of JSON string escaping are recognised (`JSON.stringify` applied repeatedly,
 * e.g. a serialized body embedded in a serialized error). Deeper layers are rare; past this
 * depth the field-name patterns below remain as a fallback.
 */
export const MAX_JSON_ESCAPE_DEPTH = 5;

function base64(s: string): string | undefined {
  try {
    if (typeof Buffer !== 'undefined') return Buffer.from(s, 'utf8').toString('base64');
    const bytes = new TextEncoder().encode(s);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  } catch {
    return undefined;
  }
}

/** Standard and URL-safe base64 of `s`, padded and unpadded. Never throws. */
function base64Forms(s: string): string[] {
  const b64 = base64(s);
  if (!b64) return [];
  const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  return [b64, b64.replace(/=+$/, ''), url, url.replace(/=+$/, '')].filter((f) => f.length > 0);
}

/** Regex source for a form; percent escapes (`%2B`) match in either case (`%2b`). */
function formPattern(f: string): string {
  return f
    .split(/(%[0-9A-Fa-f]{2})/)
    .map((part) =>
      /^%[0-9A-Fa-f]{2}$/.test(part)
        ? `%[${part[1].toUpperCase()}${part[1].toLowerCase()}][${part[2].toUpperCase()}${part[2].toLowerCase()}]`
        : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('');
}

const JSON_SHORT: Record<string, string> = {
  '"': '\\"',
  '\\': '\\\\',
  '/': '\\/',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

/**
 * Accepted textual encodings of one code point: literal; JSON short escape (`\"`, `\\`, `\/`
 * ...); `\uXXXX` per UTF-16 unit (so astral characters match as surrogate-pair escapes, in
 * any hex case, mixed with a literal half); percent-encoded UTF-8 bytes (any hex case, so
 * `%c3%bc`); `+` for a space (form encoding). Each character independently picks its form,
 * so partially encoded text matches too. Lowercased forms are compared case-insensitively.
 */
interface CharForms {
  exact: string[];
  ci: string[];
}

function charForms(cp: string): CharForms {
  const exact = new Set<string>([cp]);
  const short = JSON_SHORT[cp];
  if (short) exact.add(short);
  if (cp === ' ') exact.add('+');
  const ci = new Set<string>();
  const units = [...Array(cp.length)].map((_, i) => cp.charCodeAt(i).toString(16).padStart(4, '0'));
  ci.add(units.map((h) => `\\u${h}`).join(''));
  if (cp.length === 2) {
    // One surrogate half literal, the other escaped.
    ci.add(`\\u${units[0]}${cp[1]}`);
    ci.add(`${cp[0]}\\u${units[1]}`);
  }
  try {
    ci.add(
      [...new TextEncoder().encode(cp)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('')
    );
  } catch {
    /* unencodable: literal and escape forms still apply */
  }
  // Nested JSON escaping: each layer re-serializes the previous layer's forms (canonically, and
  // with `/` also written as `\\/`), so `\\u00fc` and `\\/` match at every supported depth.
  // Bounded by MAX_JSON_ESCAPE_DEPTH and a per-layer doubling, so the set stays small.
  const nest = (layer: Set<string>, into: Set<string>) => {
    let cur = [...layer];
    for (let d = 0; d < MAX_JSON_ESCAPE_DEPTH; d++) {
      const next = new Set<string>();
      for (const f of cur) {
        const j = attempt(() => JSON.stringify(f).slice(1, -1));
        if (j === undefined || j === f) continue;
        next.add(j);
        if (j.includes('/')) next.add(j.replace(/\//g, '\\/'));
      }
      for (const n of next) into.add(n);
      cur = [...next];
      if (!cur.length) break;
    }
  };
  nest(new Set(exact), exact);
  nest(new Set(ci), ci);
  return { exact: [...exact], ci: [...ci] };
}

/**
 * Spans where `v` occurs with each character in any of its {@link charForms}.
 *
 * Not a regex: alternatives such as `\\` (literal backslash) vs `\\\\` (short escape) are
 * ambiguous, and a backtracking regex over consecutive ambiguous groups is exponential on a
 * near miss. This scans with a set of reachable text positions per secret character, which is
 * bounded by the alternative count, so matching is polynomial for any input. Nothing is
 * decoded, so malformed escapes in the text (`%ZZ`, a truncated `%E2`) are simply non-matches.
 */
function escapeSpans(text: string, v: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const chars = Array.from(v).map(charForms);
  for (let s = 0; s < text.length; s++) {
    let cur = new Set<number>([s]);
    for (const f of chars) {
      const next = new Set<number>();
      for (const p of cur) {
        for (const e of f.exact) if (text.startsWith(e, p)) next.add(p + e.length);
        for (const c of f.ci) {
          if (text.slice(p, p + c.length).toLowerCase() === c) next.add(p + c.length);
        }
      }
      cur = next;
      if (!cur.size) break;
    }
    if (cur.size) {
      let end = s;
      for (const e of cur) if (e > end) end = e;
      spans.push([s, end]);
    }
  }
  return spans;
}

/** Run `f`, returning undefined if it throws (e.g. `encodeURIComponent` on a lone surrogate). */
function attempt(f: () => string): string | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/** Every encoded form of `s` this module recognises. Never throws. */
export function secretForms(s: string): string[] {
  const forms = new Set<string>();
  if (!s) return [];
  const base = [
    s,
    attempt(() => new URLSearchParams({ x: s }).toString().slice(2)),
    attempt(() => encodeURIComponent(s)),
    // The decoded, form-normalized value (a lone surrogate becomes U+FFFD), as a fetch wrapper
    // that reports the parsed form field would show it.
    attempt(() => new URLSearchParams(new URLSearchParams({ x: s }).toString()).get('x') ?? ''),
    // ...and that normalized value re-encoded, as a wrapper that URI-encodes the parsed field.
    attempt(() =>
      encodeURIComponent(
        s.replace(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
          '\uFFFD'
        )
      )
    ),
  ].filter((v): v is string => typeof v === 'string' && v.length > 0);
  for (const b of base) {
    forms.add(b);
    // Repeated JSON escaping: each layer is the inside of JSON.stringify of the previous one.
    let cur = b;
    for (let i = 0; i < MAX_JSON_ESCAPE_DEPTH; i++) {
      const next = attempt(() => JSON.stringify(cur).slice(1, -1));
      if (next === undefined || next === cur) break;
      forms.add(next);
      cur = next;
    }
  }
  for (const f of base64Forms(s)) forms.add(f);
  // Longest first, so a longer form is not partially consumed by a shorter one it contains.
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Replace every recognised form of each secret in `text` (and the Basic-auth form of each
 * `[user, password]` pair), then cut any surviving `client_secret` form field or (possibly
 * multiply escaped) JSON member. Never throws.
 *
 * Every occurrence of every form is located in the ORIGINAL text (overlapping matches
 * included), the covered spans are merged, and each merged span is replaced once, so inserted
 * markers are never rescanned. The marker is chosen so it contains no configured form.
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
  pairs: readonly (readonly [string | undefined, string | undefined])[] = []
): string {
  const input = typeof text === 'string' ? text : '';
  try {
    return redactUnsafe(input, secrets, pairs);
  } catch {
    // Fail closed: never return unredacted text.
    return REDACTED;
  }
}

function redactUnsafe(
  text: string,
  secrets: readonly (string | undefined)[],
  pairs: readonly (readonly [string | undefined, string | undefined])[]
): string {
  const values = new Set<string>();
  for (const s of secrets) if (typeof s === 'string' && s) values.add(s);
  for (const [u, p] of pairs) if (u && p) values.add(`${u}:${p}`);
  const forms = new Set<string>();
  for (const v of values) for (const f of secretForms(v)) forms.add(f);
  const res = [...forms].map((f) => new RegExp(formPattern(f), 'g'));
  // Escape-aware matching covers the base64 forms too (JSON may write `/` as `\/` or `\u002f`).
  const escValues = new Set<string>(values);
  for (const v of values) for (const b of base64Forms(v)) escValues.add(b);
  const collides = (m: string) =>
    res.some((re) => new RegExp(re.source).test(m)) ||
    [...escValues].some((v) => escapeSpans(m, v).length > 0);
  // A marker that contains a configured form would itself leak it; fall back to removal.
  const marker = [REDACTED, '[***]', '[secret removed]', '#'].find((m) => !collides(m)) ?? '';
  const pass = (text: string, marker: string): string => {
    const spans: Array<[number, number]> = [];
    for (const re of res) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null = re.exec(text);
      while (m !== null) {
        spans.push([m.index, m.index + m[0].length]);
        re.lastIndex = m.index + 1; // overlapping occurrences too
        m = re.exec(text);
      }
    }
    // \uXXXX, short and percent-UTF-8 escapes of any code unit, mixed with literal chars.
    for (const v of escValues) for (const sp of escapeSpans(text, v)) spans.push(sp);
    let out = text;
    if (spans.length) {
      spans.sort((a, b) => a[0] - b[0]);
      let result = '';
      let pos = 0;
      let [s0, e0] = spans[0];
      const flush = () => {
        result += text.slice(pos, s0) + marker;
        pos = e0;
      };
      for (const [s, e] of spans.slice(1)) {
        if (s <= e0) e0 = Math.max(e0, e);
        else {
          flush();
          [s0, e0] = [s, e];
        }
      }
      flush();
      out = result + text.slice(pos);
    }
    // Any client_secret field that survived (e.g. an unforeseen encoding) is cut too.
    out = out
      .replace(/(client_secret=)[^&\s]*/gi, (_, k: string) => k + marker)
      .replace(/("client_?secret"\s*:\s*")(?:[^"\\]|\\.)*"/gi, (_, k: string) => `${k}${marker}"`);
    return cutEscapedSecretMembers(out, marker);
  };
  let out = pass(text, marker);
  // A marker plus neighbouring text can recreate a secret: validate the final output and
  // strip remaining forms (removal strictly shortens the string, so this terminates).
  while (collides(out)) {
    const next = pass(out, '');
    if (next === out) return '';
    out = next;
  }
  return out;
}

/**
 * Escaped (`\"client_secret\"`) members: the closing delimiter of an escaped value cannot be
 * found reliably (an embedded quote at a deeper escape depth looks like it), so everything after
 * the key is discarded. Linear scan, no backtracking.
 */
function cutEscapedSecretMembers(v: string, marker: string): string {
  const key = /"client_?secret/gi;
  let m: RegExpExecArray | null = key.exec(v);
  while (m) {
    if (m.index > 0 && v[m.index - 1] === '\\') {
      return `${v.slice(0, m.index + m[0].length)}${marker}`;
    }
    m = key.exec(v);
  }
  return v;
}
