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

// A run of non-delimiter characters possibly containing `%XX`, `\uXXXX`, `\xXX` or `\c` escapes.
const ESCAPED_RUN =
  /(?:%[0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|\\[^\s]|[^\s"'&=<>,;\\%])+/g;

/** Decode JSON/JS backslash escapes, then percent escapes (`+` as space too), tolerantly. */
function decodeEscapes(run: string): string {
  const s = run
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(
      /\\([^\s])/g,
      (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' })[c as 'n'] ?? c
    );
  const pct = (t: string) =>
    t.replace(/(?:%[0-9A-Fa-f]{2})+/g, (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return m.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      }
    });
  return `${pct(s)}\u0000${pct(s.replace(/\+/g, ' '))}`;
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
  add(() => encodeURIComponent(secret));
  add(() => new URLSearchParams({ x: secret }).toString().slice(2));
  add(() => JSON.stringify(secret).slice(1, -1));
  add(() => JSON.stringify(JSON.stringify(secret)).slice(3, -3));
  const b64 = toBase64(secret);
  if (b64) {
    forms.add(b64);
    forms.add(b64.replace(/=+$/, ''));
    forms.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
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
    let out = formsRe ? v.replace(formsRe, REDACTED) : v;
    // Equivalent escaped spellings (`p\/ass`, `%70%2B`, `\u0070`, mixed) decode to the secret:
    // decode runs of text-plus-escapes and cut any run whose decoded value holds a secret.
    if (raws.length)
      out = out.replace(ESCAPED_RUN, (run) => {
        if (!/[%\\]/.test(run)) return run;
        const decoded = decodeEscapes(run);
        return decoded !== run && raws.some((r) => decoded.includes(r)) ? REDACTED : run;
      });
    // A secret embedded in a larger base64 value (e.g. `Basic base64(user:password)`) is not a
    // substring of any encoding of the secret alone: decode base64 runs and cut any that hold one.
    if (raws.length)
      out = out.replace(BASE64_RUN, (run) => {
        const decoded = fromBase64(run);
        return decoded && raws.some((r) => decoded.includes(r)) ? REDACTED : run;
      });
    // Credential fields that survived in a form we could not anticipate are cut too.
    return out
      .replace(/(client_secret=)[^&\s"']*/gi, `$1${REDACTED}`)
      .replace(/("client_?secret"\s*:\s*")(?:[^"\\]|\\.)*"/gi, `$1${REDACTED}"`)
      .replace(
        /(authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)(?!\[REDACTED\])[A-Za-z0-9\-._~+/]+=*/gi,
        `$1${REDACTED}`
      );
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
