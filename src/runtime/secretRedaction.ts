/**
 * Value-based redaction of credentials from errors (#762).
 *
 * Field-based sanitizing (dropping known properties such as `options.body`) can miss a
 * credential that a foreign error carries somewhere unexpected. This module instead takes the
 * actual secret values and replaces every encoding of each one — raw, URL-encoded,
 * form-encoded, JSON-escaped, base64/base64url (as in an `Authorization: Basic` header) —
 * wherever it appears: messages, names, codes, stacks, causes, headers, bodies and any other
 * nested property. The input is never mutated; a redacted copy is returned.
 *
 * Callers pass plain strings: this module never reads a `Secret` itself (see the reveal()
 * allowlist in tests/secret.test.ts).
 */

export const REDACTED = '[REDACTED]';

const MAX_DEPTH = 8;
const MAX_KEYS = 200;
const MAX_PASSES = 16;

function toBase64(s: string): string | undefined {
  try {
    if (typeof Buffer !== 'undefined') return Buffer.from(s, 'utf8').toString('base64');
    // browser: btoa needs a binary string
    return btoa(unescape(encodeURIComponent(s)));
  } catch {
    return undefined;
  }
}

function fromBase64(s: string): string | undefined {
  try {
    const std = s.replace(/-/g, '+').replace(/_/g, '/');
    if (typeof Buffer !== 'undefined') return Buffer.from(std, 'base64').toString('utf8');
    const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
    return decodeURIComponent(escape(atob(padded)));
  } catch {
    return undefined;
  }
}

// Short runs matter too: `Basic dTpmb28=` is `u:foo`. A run is cut only if it decodes to text
// that contains a secret, so a low minimum fails safe.
const BASE64_RUN = /[A-Za-z0-9+/_-]{2,}={0,2}/g;

/**
 * Decoded text with, for each decoded character, the span `[start, end)` of the input it came
 * from. Each escape of the input is decoded exactly once (a `\u005c` yields a literal
 * backslash, never the start of another escape), and the whole string is decoded at once, so
 * a credential spanning delimiters (`p\/ass word`, `p&\u0061ss`) is still found.
 */
interface Mapped {
  text: string;
  starts: number[];
  ends: number[];
}

const BACKSLASH_SIMPLE: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };

function decodeMapped(src: string, plusSpace: boolean): Mapped {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  const push = (t: string, st: number, en: number) => {
    for (const ch of t) {
      // keep surrogate pairs as one unit of text but map every code unit
      for (let k = 0; k < ch.length; k++) {
        starts.push(st);
        ends.push(en);
      }
      text += ch;
    }
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\' && i + 1 < src.length) {
      const m = /^\\u([0-9A-Fa-f]{4})|^\\x([0-9A-Fa-f]{2})/.exec(src.slice(i, i + 6));
      if (m) {
        push(String.fromCharCode(parseInt(m[1] ?? m[2], 16)), i, i + m[0].length);
        i += m[0].length;
        continue;
      }
      const n = src[i + 1];
      push(BACKSLASH_SIMPLE[n] ?? n, i, i + 2);
      i += 2;
      continue;
    }
    if (c === '%' && /^%[0-9A-Fa-f]{2}$/.test(src.slice(i, i + 3))) {
      // collect a run of %XX bytes and decode it as UTF-8, falling back to bytes as latin-1
      let j = i;
      const bytes: number[] = [];
      while (/^%[0-9A-Fa-f]{2}$/.test(src.slice(j, j + 3))) {
        bytes.push(parseInt(src.slice(j + 1, j + 3), 16));
        j += 3;
      }
      let decoded: string | undefined;
      try {
        decoded = decodeURIComponent(src.slice(i, j));
      } catch {
        decoded = undefined;
      }
      if (decoded !== undefined && decoded.length === bytes.length) {
        for (let k = 0; k < bytes.length; k++) push(decoded[k], i + 3 * k, i + 3 * k + 3);
      } else if (decoded !== undefined) {
        push(decoded, i, j); // multi-byte: map the whole run
      } else {
        for (let k = 0; k < bytes.length; k++)
          push(String.fromCharCode(bytes[k]), i + 3 * k, i + 3 * k + 3);
      }
      i = j;
      continue;
    }
    push(plusSpace && c === '+' ? ' ' : c, i, i + 1);
    i++;
  }
  return { text, starts, ends };
}

/** Re-decode a mapped text, composing spans back to the original input. */
function compose(outer: Mapped, plusSpace: boolean): Mapped {
  const inner = decodeMapped(outer.text, plusSpace);
  const starts = inner.starts.map((s) => outer.starts[s]);
  const ends = inner.ends.map((e) => outer.ends[e - 1]);
  return { text: inner.text, starts, ends };
}

/** Every decoded view of `src` (escapes decoded once, twice, with/without `+` as space). */
function decodedViews(src: string): Mapped[] {
  const base: Mapped = {
    text: src,
    starts: Array.from({ length: src.length }, (_, i) => i),
    ends: Array.from({ length: src.length }, (_, i) => i + 1),
  };
  const views: Mapped[] = [base];
  if (!/[%\\+]/.test(src)) return views;
  for (const p1 of [false, true]) {
    const l1 = compose(base, p1);
    views.push(l1);
    if (/[%\\+]/.test(l1.text)) for (const p2 of [false, true]) views.push(compose(l1, p2));
  }
  return views;
}

/** Plain decoded variants of a string (used on base64 payloads). */
function decodedVariants(s: string): string[] {
  return decodedViews(s).map((v) => v.text);
}

const BUILTIN_ERROR_PROTOTYPES: ReadonlySet<object> = new Set(
  [
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    ReferenceError,
    EvalError,
    URIError,
    (globalThis as any).AggregateError,
  ]
    .filter((c): c is ErrorConstructor => typeof c === 'function')
    .map((c) => c.prototype)
);

/**
 * A regex source matching `form` literally, except that percent escapes (`%2B`) also match
 * in any hex case (`%2b`), since decoders accept both.
 */
function formPattern(form: string): string {
  let out = '';
  for (let i = 0; i < form.length; i++) {
    const esc = form.slice(i, i + 3);
    if (/^%[0-9A-Fa-f]{2}$/.test(esc)) {
      out += '%';
      for (const c of esc.slice(1))
        out += /[0-9]/.test(c) ? c : `[${c.toUpperCase()}${c.toLowerCase()}]`;
      i += 2;
    } else {
      out += form[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

/** Every textual encoding under which `secret` can appear in an error. */
export function secretEncodings(secret: string): string[] {
  if (!secret) return [];
  const forms = new Set<string>([secret]);
  const add = (f: () => string | undefined) => {
    try {
      const v = f();
      if (v) forms.add(v);
    } catch {
      /* ignore an encoding that cannot represent this value */
    }
  };
  const pct: string[] = [];
  add(() => encodeURIComponent(secret));
  add(() => new URLSearchParams({ x: secret }).toString().slice(2));
  // Strict RFC 3986 percent-encoding: also escapes !'()* which encodeURIComponent keeps.
  add(() =>
    encodeURIComponent(secret).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    )
  );
  for (const f of forms) if (f !== secret) pct.push(f);
  // Upper- and lower-case hex for every percent-encoded form.
  for (const f of pct) {
    forms.add(f.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    forms.add(f.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase()));
  }
  add(() => JSON.stringify(secret).slice(1, -1));
  add(() => JSON.stringify(secret).slice(1, -1).replace(/\//g, '\\/'));
  add(() => JSON.stringify(JSON.stringify(secret)).slice(3, -3));
  const b64 = toBase64(secret);
  if (b64) {
    const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
    forms.add(b64); // base64, padded
    forms.add(b64.replace(/=+$/, '')); // base64, unpadded
    forms.add(url); // base64url, padded
    forms.add(url.replace(/=+$/, '')); // base64url, unpadded
  }
  return [...forms].filter((f) => f.length > 0);
}

/** A compiled set of secret encodings, longest first so that a superstring is cut whole. */
export interface SecretRedactor {
  string(value: string): string;
  deep<T>(value: T): T;
}

export interface SecretRedactorOptions {
  /**
   * Error prototypes whose class may be kept on a redacted copy (e.g. CamundaAuthError).
   * Any other non-built-in error prototype is replaced with Error.prototype, so inherited
   * toJSON/inspect hooks or getters of a foreign class cannot re-expose a credential.
   */
  trustedErrorPrototypes?: object[];
}

export function createSecretRedactor(
  secrets: Iterable<string | undefined | null>,
  opts: SecretRedactorOptions = {}
): SecretRedactor {
  const trustedProtos = new Set<object>([
    ...BUILTIN_ERROR_PROTOTYPES,
    ...(opts.trustedErrorPrototypes ?? []),
  ]);
  const raws = [...secrets].filter((s): s is string => typeof s === 'string' && s.length > 0);
  const forms = new Set<string>();
  for (const s of raws) for (const f of secretEncodings(s)) forms.add(f);
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  const formsRe = ordered.length ? new RegExp(ordered.map(formPattern).join('|'), 'g') : null;
  const redactString = (v: string): string => {
    // Literal encodings and decoded matches are located on the ORIGINAL text and cut in one
    // pass: replacing literals first could split a composite encoding (e.g. a Basic base64 run)
    // so that the decoded check no longer recognised the credential inside it.
    // Spans are merged before cutting, so overlapping matches of different secrets are cut as
    // one region. Repeat until a pass changes nothing, so a fragment left by one cut (or a
    // secret formed by joining text around a cut) cannot survive. If no fixpoint is reached
    // within the bound (e.g. a secret occurring inside the marker itself), fail closed.
    let out = v;
    if (raws.length) {
      let stable = false;
      for (let i = 0; i < MAX_PASSES; i++) {
        const again = cutDecoded(out);
        if (again === out) {
          stable = true;
          break;
        }
        out = again;
      }
      if (!stable) return REDACTED;
    }
    // Credential fields that survived in a form we could not anticipate are cut too.
    return out
      .replace(/(client_secret=)[^&\s"']*/gi, `$1${REDACTED}`)
      .replace(/("client_?secret"\s*:\s*")(?:[^"\\]|\\.)*"/gi, `$1${REDACTED}"`)
      .replace(
        /(authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)(?!\[REDACTED\])[A-Za-z0-9\-._~+/]+=*/gi,
        `$1${REDACTED}`
      );
  };
  const holdsSecret = (t: string) => raws.some((r) => t.includes(r));
  // Equivalent spellings (`p\/ass`, `%70%2B`, `\u0070`, form `+`, mixed, spanning delimiters)
  // and secrets inside a larger base64 value (`Basic base64(user:password)`, itself possibly
  // form-encoded, or holding a form-encoded secret) are found on decoded views of the whole
  // string and cut at their original spans.
  const cutDecoded = (src: string): string => {
    const spans: Array<[number, number]> = [];
    for (const view of decodedViews(src)) {
      const mark = (from: number, to: number) => {
        if (to > from) spans.push([view.starts[from], view.ends[to - 1]]);
      };
      if (formsRe)
        for (const m of view.text.matchAll(formsRe))
          mark(m.index ?? 0, (m.index ?? 0) + m[0].length);
      for (const r of raws) {
        let at = view.text.indexOf(r);
        while (at !== -1) {
          mark(at, at + r.length);
          at = view.text.indexOf(r, at + 1);
        }
      }
      for (const m of view.text.matchAll(BASE64_RUN)) {
        const decoded = fromBase64(m[0]);
        if (decoded && decodedVariants(decoded).some(holdsSecret))
          mark(m.index ?? 0, (m.index ?? 0) + m[0].length);
      }
    }
    if (!spans.length) return src;
    spans.sort((x, y) => x[0] - y[0]);
    let res = '';
    let pos = 0;
    let curS = spans[0][0];
    let curE = spans[0][1];
    const flush = () => {
      res += src.slice(pos, curS) + REDACTED;
      pos = curE;
    };
    for (const [s, e] of spans.slice(1)) {
      if (s <= curE) curE = Math.max(curE, e);
      else {
        flush();
        curS = s;
        curE = e;
      }
    }
    flush();
    return res + src.slice(pos);
  };
  const deep = (value: unknown, depth: number, seen: Map<object, unknown>): unknown => {
    if (typeof value === 'string') return redactString(value);
    if (value === null || value === undefined) return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      // A numeric credential (e.g. password 123456789) survives JSON/inspect as text: keep the
      // primitive only when its textual form holds nothing to cut.
      const text = String(value);
      const red = redactString(text);
      return red === text ? value : red;
    }
    // A symbol's description can carry a credential: return a redacted textual form.
    if (typeof value === 'symbol') return redactString(value.toString());
    if (typeof value === 'function') return undefined;
    const obj = value as object;
    if (seen.has(obj)) return seen.get(obj);
    if (depth >= MAX_DEPTH) return '[Truncated]';
    // Every access to a foreign object happens inside this try: a hostile getter or Proxy
    // trap cannot escape, and whatever it throws is dropped.
    try {
      if (obj instanceof URLSearchParams) return redactString(obj.toString());
      if (typeof Headers !== 'undefined' && obj instanceof Headers) {
        const h: Record<string, string> = {};
        seen.set(obj, h);
        obj.forEach((v, k) => {
          h[redactString(k)] = redactString(v);
        });
        return h;
      }
      if (obj instanceof Map) {
        const m: Record<string, unknown> = {};
        seen.set(obj, m);
        for (const [k, v] of obj) m[redactString(String(k))] = deep(v, depth + 1, seen);
        return m;
      }
      if (Array.isArray(obj)) {
        const arr: unknown[] = [];
        seen.set(obj, arr);
        for (const v of obj.slice(0, MAX_KEYS)) arr.push(deep(v, depth + 1, seen));
        return arr;
      }
      if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) {
        return '[Binary]';
      }
      let out: Record<string, unknown>;
      const isErr = obj instanceof Error;
      if (isErr) {
        const proto = Object.getPrototypeOf(obj);
        // Keep a trusted class (e.g. CamundaAuthError) for instanceof checks, but never run its
        // constructor: properties are copied, redacted, below. A foreign class is dropped, so its
        // inherited toJSON/inspect hooks or getters cannot run on the copy.
        out = Object.create(trustedProtos.has(proto) ? proto : Error.prototype) as Record<
          string,
          unknown
        >;
      } else {
        out = {};
      }
      seen.set(obj, out);
      const keys = new Set<string>();
      for (const k of Object.keys(obj).slice(0, MAX_KEYS)) keys.add(k);
      if (isErr) for (const k of ['name', 'message', 'stack', 'code', 'cause']) keys.add(k);
      for (const k of keys) {
        let raw: unknown;
        try {
          if (!(k in obj)) continue;
          raw = (obj as any)[k];
        } catch {
          continue;
        }
        const red = deep(raw, depth + 1, seen);
        if (red === undefined) continue;
        Object.defineProperty(out, redactString(k), {
          value: red,
          writable: true,
          configurable: true,
          enumerable: !isErr || Object.keys(obj).includes(k),
        });
      }
      return out;
    } catch {
      return '[Unreadable]';
    }
  };
  return {
    string: redactString,
    deep: <T>(value: T): T => deep(value, 0, new Map()) as T,
  };
}
