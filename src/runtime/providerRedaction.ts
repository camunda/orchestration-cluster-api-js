// Redaction of bring-your-own `authProvider` credentials (#4, #1028).
//
// Provider header values are not part of the hydrated configuration, so the configured-secret
// redactor cannot see them. This module tracks the values a provider returned (a bounded window
// plus values pinned by in-flight requests) and sanitizes everything derived from a provider-
// authenticated request: transport errors, error-response bodies and provider rejections.
// `CamundaCore` only wires it up: `wrapFetch` (outermost fetch layer), `redactError`,
// `knownSecrets` (fed to the output redactor), and `recordRequest` / `recordLookup`.
import { MIN_REDACT_INPUT, REDACTED, redactDeep } from './secretRedaction';

export class ProviderRedaction {
  readonly #redactor: () => (t: string) => string;
  readonly #active: () => boolean;
  /**
   * @param redactor the client's current output redactor (it includes {@link knownSecrets}).
   * @param active whether an `authProvider` is currently configured.
   */
  constructor(redactor: () => (t: string) => string, active: () => boolean) {
    this.#redactor = redactor;
    this.#active = active;
  }
  /** Window values plus every value pinned by an in-flight request. Identity-stable while unchanged. */
  knownSecrets(): readonly string[] {
    return this.#knownProviderSecrets();
  }
  /** Fetch wrapper (outermost) pinning a request's provider values and redacting what it yields. */
  wrapFetch(inner: (input: any, init?: any) => Promise<Response>) {
    return this.#pinningFetch(inner);
  }
  /** Sanitizes an error (and its cause chain) against the current output redactor. */
  redactError(e: unknown): unknown {
    return ProviderRedaction.#redactErrorChain(e, this.#redactor());
  }
  /** Called by the auth interceptor with the outgoing request and the provider headers it carries. */
  recordRequest(req: object, hdrs: Record<string, string> | undefined): void {
    this.#requestSecrets.set(req, ProviderRedaction.#providerValues(hdrs));
  }
  /** Records the headers of a provider lookup; `hold` pins them for a bounded time (direct callers). */
  recordLookup(hdrs: Record<string, string>, hold: boolean): void {
    const values = ProviderRedaction.#providerValues(hdrs);
    // Direct lookups (Falcon's topology probe sends them through `_fetch`, bypassing the
    // auth interceptor) stay pinned in their own bounded queue, so interceptor lookups that
    // rotate the window cannot evict them before their fetch starts.
    if (hold && values.length) {
      this.#acquirePins(values);
      this.#heldLookups.push(values);
      const old =
        this.#heldLookups.length > ProviderRedaction.#HELD_LOOKUPS
          ? this.#heldLookups.shift()
          : undefined;
      if (old) this.#releasePins(old);
    }
    const known = this.#providerSecrets;
    if (values.some((v) => !known.includes(v))) {
      const merged = [...values, ...known.filter((k) => !values.includes(k))];
      this.#providerSecrets = merged.slice(0, ProviderRedaction.#PROVIDER_SECRET_WINDOW);
    }
  }
  /**
   * Header values the auth provider returned recently: a bounded window of the most recent
   * distinct values (raw and HTTP-whitespace-trimmed, since `Headers.set()` trims), so values
   * from concurrent in-flight requests stay redacted. Replaced, never mutated, so identity
   * changes invalidate the redactor cache.
   */
  #providerSecrets: readonly string[] = [];
  static readonly #PROVIDER_SECRET_WINDOW = 64;
  /** Values of the most recent direct `getAuthHeaders()` lookups, pinned (bounded). */
  #heldLookups: string[][] = [];
  static readonly #HELD_LOOKUPS = 8;
  /** Provider values pinned by in-flight requests (refcounted), so window eviction cannot unredact them. */
  #pinnedSecrets = new Map<string, number>();
  /** Secrets of each provider-authenticated request, released when its fetch settles. */
  #requestSecrets = new WeakMap<object, string[]>();
  #knownCache?: { base: readonly string[]; pins: number; list: readonly string[] };
  #pinVersion = 0;
  /** Window values plus every value pinned by an in-flight request. Identity-stable while unchanged. */
  #knownProviderSecrets(): readonly string[] {
    const base = this.#providerSecrets;
    if (this.#pinnedSecrets.size === 0) return base;
    const c = this.#knownCache;
    if (c && c.base === base && c.pins === this.#pinVersion) return c.list;
    const extra = [...this.#pinnedSecrets.keys()].filter((k) => !base.includes(k));
    const list = extra.length ? [...base, ...extra] : base;
    this.#knownCache = { base, pins: this.#pinVersion, list };
    return list;
  }
  /** Values to redact for one provider header value: raw, trimmed, scheme payload, decoded Basic parts. */
  static #secretVariants(v: string): string[] {
    const out: string[] = [];
    const add = (x: string | undefined) => {
      if (x && x.length > 0 && !out.includes(x)) out.push(x);
    };
    add(v);
    const t = v.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
    add(t);
    const m = /^([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*)[ \t]+(\S.*)$/.exec(t);
    if (m) {
      const payload = m[2].replace(/[\t ]+$/, '');
      add(payload);
      if (m[1].toLowerCase() === 'basic') {
        try {
          const decoded = atob(payload);
          add(decoded);
          const i = decoded.indexOf(':');
          if (i >= 0) {
            add(decoded.slice(0, i));
            add(decoded.slice(i + 1));
          }
        } catch {
          /* not base64 */
        }
      }
    }
    return out;
  }
  /** Fetch wrapper (outermost) releasing a request's pinned provider secrets once it settles. */
  #pinningFetch(inner: (input: any, init?: any) => Promise<Response>) {
    return async (input: any, init?: any) => {
      // The auth interceptor only records a request's provider values; they are pinned here,
      // when the request actually reaches the transport, and released when it settles. A
      // request rejected in between (a retry stopped at its lease cutoff, a cancelled retry)
      // never pins, so nothing outlives it.
      let pinned = input && typeof input === 'object' ? this.#requestSecrets.get(input) : undefined;
      if (pinned) this.#requestSecrets.delete(input);
      // Requests that bypass the auth interceptor (Falcon's topology probe through
      // `client._fetch`) carry provider headers too: pin the known provider values they hold.
      if (!pinned && this.#active()) {
        const vals = this.#providerValuesIn(input, init);
        // Malformed headers (e.g. a provider value with a control character, or a name that
        // embeds a credential): the platform's validation error would quote them verbatim and
        // they cannot be matched as known values, so refuse with a fixed message and no cause.
        if (vals === undefined) throw ProviderRedaction.#invalidHeadersError();
        if (vals.length) pinned = vals;
      }
      if (pinned) this.#acquirePins(pinned);
      try {
        if (!pinned) {
          if (!this.#active()) return await inner(input, init);
          // A provider is set: a transport error may still echo a credential (window values).
          try {
            return await inner(input, init);
          } catch (e) {
            throw ProviderRedaction.#redactErrorChain(e, this.#redactor());
          }
        }
        // Redact everything derived from this request while its values are still pinned:
        // after release, window eviction could leave an echoed credential unredacted in a
        // transport error or an error body that is parsed and logged later.
        let res: Response;
        try {
          res = await inner(input, init);
        } catch (e) {
          throw ProviderRedaction.#redactErrorChain(e, this.#redactor());
        }
        if (res.ok || !res.body) return res;
        const headers = new Headers(res.headers);
        headers.delete('content-length'); // body length changes with redaction
        headers.delete('content-encoding'); // text() already decoded it
        // Capture the redactor while the values are pinned; it alone keeps them, and only as
        // long as this response body is unread.
        let r: ((t: string) => string) | undefined = this.#redactor();
        const resInit = { status: res.status, statusText: r(res.statusText), headers };
        // Return the status now and redact the body lazily: buffering it first would hide a
        // 429/503 (proof of not-applied) from send tracking until the body finished, so a
        // cancel while the body is pending would wrongly report an unknown outcome.
        // Read through an explicit reader so cancel() can abort a pending read: once text()
        // locks the body, body.cancel() rejects and the stalled read (and r) would stay alive.
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined = res.body.getReader();
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(c) {
              const rd = reader as ReadableStreamDefaultReader<Uint8Array>;
              const red = r as (t: string) => string;
              try {
                const dec = new TextDecoder();
                let raw = '';
                for (;;) {
                  const { done, value } = await rd.read();
                  if (done) break;
                  raw += dec.decode(value, { stream: true });
                }
                raw += dec.decode();
                if (reader === undefined) return; // cancelled while reading
                c.enqueue(new TextEncoder().encode(ProviderRedaction.#redactBody(raw, red)));
                c.close();
              } catch (e) {
                // Keep the status (retry / not-found classification): the body read rejects instead.
                if (reader !== undefined) c.error(ProviderRedaction.#redactErrorChain(e, red));
              } finally {
                reader = undefined;
                r = undefined;
              }
            },
            cancel(reason) {
              const rd = reader;
              reader = undefined;
              r = undefined;
              return rd?.cancel(reason).catch(() => {});
            },
          },
          { highWaterMark: 0 }
        ); // demand-driven: an unread body never reads the transport
        return new Response(body, resInit);
      } finally {
        if (pinned) this.#releasePins(pinned);
      }
    };
  }
  #acquirePins(values: readonly string[]): void {
    for (const v of values) {
      const n = this.#pinnedSecrets.get(v) ?? 0;
      if (n === 0) this.#pinVersion++;
      this.#pinnedSecrets.set(v, n + 1);
    }
  }
  #releasePins(values: readonly string[]): void {
    for (const v of values) {
      const n = (this.#pinnedSecrets.get(v) ?? 1) - 1;
      if (n <= 0) {
        this.#pinnedSecrets.delete(v);
        this.#pinVersion++;
      } else this.#pinnedSecrets.set(v, n);
    }
  }
  /** Redacts a body; JSON is redacted per string (keys and values) so it stays valid and untruncated. */
  static #redactBody(text: string, r: (t: string) => string): string {
    let parsed: unknown;
    let hit = false;
    try {
      // Validate first (linear): the token regex below then only ever sees well-formed JSON,
      // so an unterminated string full of escaped quotes cannot make it rescan quadratically.
      JSON.parse(text);
    } catch {
      return r(text);
    }
    try {
      // Numbers are redacted on the raw tokens (as JSON strings) before parsing, so a numeric
      // credential beyond double precision is caught and the body stays valid JSON.
      const pre = text.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (m) => {
        if (m.startsWith('"') || r(m) === m) return m;
        hit = true;
        return JSON.stringify(REDACTED);
      });
      parsed = JSON.parse(pre);
    } catch {
      return r(text);
    }
    const walk = (v: unknown, d: number): unknown => {
      if (typeof v === 'string') {
        const x = r(v);
        if (x !== v) hit = true;
        return x;
      }
      if (typeof v === 'number') {
        // A numeric credential echoed as a JSON number (redacted like redactDeep does).
        const t = String(v);
        if (r(t) === t) return v;
        hit = true;
        return REDACTED;
      }
      if (!v || typeof v !== 'object' || d > 64) return d > 64 ? null : v;
      if (Array.isArray(v)) return v.map((x) => walk(x, d + 1));
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        const rk = r(k);
        if (rk !== k) hit = true;
        o[rk] = walk(x, d + 1);
      }
      return o;
    };
    const walked = walk(parsed, 0);
    if (hit || !ProviderRedaction.#rawHasSecret(text, r)) return JSON.stringify(walked);
    // The raw text holds a secret the parsed values no longer show: keep the result valid
    // JSON, retaining only the (redacted) Problem Details fields and dropping the rest.
    const keep: Record<string, unknown> = { detail: REDACTED };
    if (walked && typeof walked === 'object' && !Array.isArray(walked)) {
      for (const k of ['type', 'title', 'status', 'instance']) {
        const v = (walked as Record<string, unknown>)[k];
        if (v !== undefined) keep[k] = v;
      }
    }
    return JSON.stringify(keep);
  }
  /**
   * Whether the raw text contains a secret. Checked in overlapping windows no larger than the
   * redactor's EFFECTIVE input cap (which a large secret set can lower below
   * MIN_REDACT_INPUT), so a large body's truncation is never mistaken for a hit.
   */
  static #rawHasSecret(text: string, r: (t: string) => string): boolean {
    const cap = (r as { inputCap?: unknown }).inputCap;
    const w = Math.min(
      MIN_REDACT_INPUT,
      typeof cap === 'number' ? Math.floor(cap) : MIN_REDACT_INPUT
    );
    // Fail closed when windows cannot be scanned without truncation.
    if (!(w >= 2)) return r(text) !== text;
    for (let i = 0; i < text.length; i += w / 2) {
      const s = text.slice(i, i + w);
      if (r(s) !== s) return true;
      if (i + w >= text.length) break;
    }
    return false;
  }
  /**
   * Redacts message/stack and nested causes (including string causes). Errors that cannot be
   * rewritten in place (frozen, read-only) are replaced by a sanitized copy keeping name/code.
   */
  static #redactErrorChain(e: unknown, r: (t: string) => string, d = 0): unknown {
    if (typeof e === 'string') return r(e);
    if (!e || typeof e !== 'object') return e;
    const cur: any = e;
    if (d >= 8) {
      // Beyond the depth limit: a redacted placeholder, never the raw subtree.
      const t: any = new Error(`${REDACTED} [error chain truncated]`);
      t.stack = undefined;
      return t;
    }
    const read = (k: string) => {
      try {
        return cur[k];
      } catch {
        return undefined;
      }
    };
    const msg = read('message');
    const stack = read('stack');
    const cause = read('cause');
    const name = read('name');
    const code = read('code');
    const errors = read('errors');
    const want: Record<string, unknown> = {};
    if (typeof msg === 'string') want.message = r(msg);
    if (typeof name === 'string') want.name = r(name);
    if (typeof code === 'string') want.code = r(code);
    // Aggregate members are kept (retry classification inspects them) and sanitized recursively.
    if (Array.isArray(errors)) {
      const next = errors.map((x) => ProviderRedaction.#redactErrorChain(x, r, d + 1));
      want.errors = next.every((x, i) => x === errors[i]) ? errors : next;
    }
    if (typeof stack === 'string') want.stack = r(stack);
    if (cause !== undefined) want.cause = ProviderRedaction.#redactErrorChain(cause, r, d + 1);
    // Every other own property (structured metadata such as status, errno, details) is
    // sanitized too; non-secret primitives survive unchanged, so retry classification still works.
    // A key that itself embeds a credential is dropped.
    const handled = new Set(['message', 'stack', 'cause', 'name', 'code', 'errors']);
    const drop: (string | symbol)[] = [];
    let keys: (string | symbol)[] = [];
    try {
      keys = Reflect.ownKeys(cur);
    } catch {
      keys = [];
    }
    const extra: [string | symbol, unknown][] = [];
    for (const k of keys) {
      if (typeof k === 'string' && handled.has(k)) continue;
      const label = typeof k === 'string' ? k : (k.description ?? '');
      if (r(label) !== label) {
        drop.push(k);
        continue;
      }
      let v: unknown;
      try {
        v = cur[k];
      } catch {
        drop.push(k);
        continue;
      }
      const safe = redactDeep(v, r);
      if (safe !== v) extra.push([k, safe]);
    }
    // Serialization/inspection hooks (own or inherited) and private state of user-defined
    // Error subclasses can expose secrets the redaction above cannot see. Only plain built-in
    // errors are rewritten in place; anything else becomes a sanitized plain-Error copy.
    const hooks: (string | symbol)[] = [
      'toJSON',
      'toString',
      Symbol.for('nodejs.util.inspect.custom'),
    ];
    for (const k of keys) if (hooks.includes(k) && !drop.includes(k)) drop.push(k);
    let ok = ProviderRedaction.#isBuiltinError(cur);
    for (const k of drop) {
      try {
        delete cur[k];
      } catch {
        /* non-configurable */
      }
      try {
        if (Reflect.ownKeys(cur).includes(k)) ok = false;
      } catch {
        ok = false;
      }
    }
    for (const [k, v] of extra) {
      try {
        cur[k] = v;
      } catch {
        /* read-only */
      }
      let now: unknown;
      try {
        now = cur[k];
      } catch {
        now = undefined;
      }
      if (now !== v) ok = false;
    }
    for (const [k, v] of Object.entries(want)) {
      if (read(k) === v) continue;
      try {
        cur[k] = v;
      } catch {
        /* read-only */
      }
      if (read(k) !== v) ok = false;
    }
    if (ok) return e;
    const copy: any = new Error(typeof want.message === 'string' ? want.message : '');
    if (typeof want.name === 'string') copy.name = want.name;
    if (code !== undefined) copy.code = 'code' in want ? want.code : code;
    if ('errors' in want) copy.errors = want.errors;
    copy.stack = typeof want.stack === 'string' ? want.stack : copy.stack;
    if ('cause' in want) copy.cause = want.cause;
    for (const [k, v] of extra) if (typeof k === 'string') copy[k] = v;
    for (const k of keys) {
      if (typeof k !== 'string' || handled.has(k) || drop.includes(k)) continue;
      if (typeof cur[k] === 'function') continue;
      if (extra.some(([x]) => x === k)) continue;
      try {
        copy[k] = cur[k]; // already verified unchanged by redaction
      } catch {
        /* skip */
      }
    }
    return copy;
  }
  /** True when `e`'s prototype is a built-in Error prototype (no user-defined hooks or private state). */
  static #isBuiltinError(e: object): boolean {
    let proto: unknown;
    try {
      proto = Object.getPrototypeOf(e);
    } catch {
      return false;
    }
    const builtins: unknown[] = [
      Error.prototype,
      TypeError.prototype,
      RangeError.prototype,
      SyntaxError.prototype,
      ReferenceError.prototype,
      EvalError.prototype,
      URIError.prototype,
    ];
    if (typeof AggregateError !== 'undefined') builtins.push(AggregateError.prototype);
    if (typeof DOMException !== 'undefined') builtins.push(DOMException.prototype);
    return builtins.includes(proto);
  }
  /** Called by the auth interceptor with the outgoing request and the provider secrets it carries. */
  static #providerValues(hdrs: Record<string, string> | undefined): string[] {
    const values: string[] = [];
    for (const v of Object.values(hdrs ?? {})) {
      if (typeof v !== 'string') continue;
      for (const x of ProviderRedaction.#secretVariants(v)) if (!values.includes(x)) values.push(x);
    }
    return values;
  }
  /** Known provider secret variants present in a request's headers (Request input and init). */
  /** `undefined` when the headers cannot be parsed (invalid name or value). */
  #providerValuesIn(input: any, init?: any): string[] | undefined {
    const known = this.#knownProviderSecrets();
    const out: string[] = [];
    let bad = false;
    const scan = (h: unknown) => {
      try {
        if (!h) return;
        new Headers(h as any).forEach((v) => {
          for (const x of ProviderRedaction.#secretVariants(v))
            if (known.includes(x) && !out.includes(x)) out.push(x);
        });
      } catch {
        bad = true;
      }
    };
    if (input instanceof Request) scan(input.headers);
    scan(init?.headers);
    return bad ? undefined : out;
  }
  /** Fixed-message refusal for headers the platform rejects; carries no cause or raw input. */
  static #invalidHeadersError(): TypeError {
    return new TypeError('request has an invalid header name or value; request refused');
  }
}
