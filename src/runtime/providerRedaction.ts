// Redaction of bring-your-own `authProvider` credentials (#4, #1028).
//
// Provider header values are not part of the hydrated configuration, so the configured-secret
// redactor cannot see them. This module tracks the values a provider returned (a bounded window
// plus values pinned by in-flight requests) and sanitizes everything derived from a provider-
// authenticated request: transport errors, error-response bodies and provider rejections.
// The same fetch boundary redacts transport errors and error-response bodies for the built-in
// strategies too (configured credentials and the OAuth access token), so every auth layer
// shares one redaction path (#1013).
// `CamundaCore` only wires it up: `wrapFetch` (outermost fetch layer), `redactError`,
// `knownSecrets` (fed to the output redactor), and `recordRequest` / `recordLookup`.

import { basicCredentialVariants } from './basicCredentials';
import { redactErrorChain } from './errorChainRedaction';
import { createRedactor, MIN_REDACT_INPUT, REDACTED } from './secretRedaction';
import { copyCallTiming } from './transportPool';

export class ProviderRedaction {
  readonly #redactor: () => (t: string) => string;
  readonly #secrets: () => readonly string[];
  readonly #active: () => boolean;
  /**
   * @param redactor the client's current output redactor (it includes {@link knownSecrets}).
   * @param secrets the secret set the current output redactor is built from.
   * @param active whether an `authProvider` is currently configured.
   */
  constructor(
    redactor: () => (t: string) => string,
    secrets: () => readonly string[],
    active: () => boolean
  ) {
    this.#redactor = redactor;
    this.#secrets = secrets;
    this.#active = active;
  }
  /** Window values plus every value pinned by an in-flight request. Identity-stable while unchanged. */
  knownSecrets(): readonly string[] {
    return this.#knownProviderSecrets();
  }
  /** Sanitizes an error (and its cause chain) against the current output redactor. */
  redactError(e: unknown): unknown {
    return redactErrorChain(e, this.#redactor());
  }
  /** Called by the auth interceptor with the outgoing request and the provider headers it carries. */
  recordRequest(req: object, hdrs: Record<string, string> | undefined): void {
    this.#requestSecrets.set(req, ProviderRedaction.#providerValues(hdrs));
  }
  /**
   * Provider values (with their redaction variants) the auth interceptor recorded for this
   * request, without consuming them. Outer layers (telemetry previews) snapshot them before
   * the request reaches {@link wrapFetch}, where window eviction cannot drop them.
   */
  requestSecrets(input: unknown): readonly string[] {
    if (!input || typeof input !== 'object') return [];
    return this.#requestSecrets.get(input) ?? [];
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
  /** Pins the values of `hdrs` while `fn` runs, so errors it raises are redacted with them. */
  async holdDuring<T>(hdrs: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const values = ProviderRedaction.#providerValues(hdrs);
    this.#acquirePins(values);
    try {
      return await fn();
    } finally {
      this.#releasePins(values);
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
        for (const x of basicCredentialVariants(payload)) add(x);
      }
    }
    return out;
  }
  /** Secrets current when each request entered the client (before telemetry hooks ran). */
  #sendTimeSecrets = new WeakMap<object, readonly string[]>();
  /**
   * Outermost fetch layer: snapshots the client's secrets as the request enters, before any
   * telemetry `beforeRequest` hook runs. A hook that rotates credentials (e.g. reconfigures
   * mTLS) would otherwise replace them before {@link wrapFetch} snapshots, leaving the pending
   * request's old key or passphrase unredacted in its transport error or error body (#1013).
   */
  captureFetch(inner: (input: any, init?: any) => Promise<Response>) {
    return (input: any, init?: any) => {
      // A URL-only call (`fetch(url)`) has no object to key the snapshot on: give it a fresh,
      // empty init (equivalent to none) so its send-time secrets survive a rotating hook too.
      if (!ProviderRedaction.#captureKey(input, init)) init = {};
      const key = ProviderRedaction.#captureKey(input, init) as object;
      this.#sendTimeSecrets.set(key, this.#snapshotSecrets());
      return inner(input, init);
    };
  }
  static #captureKey(input: unknown, init: unknown): object | undefined {
    if (input && typeof input === 'object') return input;
    if (init && typeof init === 'object') return init;
    return undefined;
  }
  /** Fetch wrapper (outermost) pinning provider secrets until the request settles. */
  wrapFetch(inner: (input: any, init?: any) => Promise<Response>) {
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
        if (vals.length) pinned = vals;
      }
      if (pinned) this.#acquirePins(pinned);
      try {
        // Unpinned with a provider set: a transport error may still echo a credential
        // (window values), so the call below redacts it too. Without a provider the same holds
        // for configured credentials (Basic password, static bearer token, OAuth access token,
        // mTLS key and passphrase): every auth layer goes through this one boundary (#1013).
        // Redact everything derived from this request while its values are still pinned:
        // after release, window eviction could leave an echoed credential unredacted in a
        // transport error or an error body that is parsed and logged later.
        // Snapshot the redactor as the request is sent: it knows the credential this request
        // carries. A refresh or reconfiguration while the request is pending replaces the
        // current redactor, so everything derived from the request is redacted with both.
        // One redactor over the union of both secret sets (never two passes in sequence: an
        // overlapping old/current pair would leave part of one exposed, and a marker could
        // reintroduce a secret masked by the other pass).
        // Plus the credential the request actually carries: a request that bypasses the auth
        // interceptor (Falcon's topology probe) may send a token a refresh has since replaced,
        // so the snapshot alone could miss it.
        const sent = [
          ...new Set([
            ...this.#takeSendTimeSecrets(input, init),
            ...this.#snapshotSecrets(),
            ...ProviderRedaction.#authorizationIn(input, init),
          ]),
        ];
        const redact = () => {
          const now = this.#snapshotSecrets();
          if (now.every((x) => sent.includes(x)) && sent.every((x) => now.includes(x)))
            return this.#redactor();
          return createRedactor([...new Set([...sent, ...now])]);
        };
        let res: Response;
        try {
          res = await inner(input, init);
        } catch (e) {
          throw redactErrorChain(e, redact());
        }
        if (!res.body) return res;
        if (res.ok) {
          // Successful bytes pass through unchanged, but a body stream that fails mid-read can
          // still carry a credential (message or nested cause): redact its error chain.
          let src: ReadableStreamDefaultReader<Uint8Array> | undefined = res.body.getReader();
          const okBody = ProviderRedaction.#byteStream({
            async pull(c) {
              const rd = src as ReadableStreamDefaultReader<Uint8Array>;
              try {
                for (;;) {
                  const { done, value } = await rd.read();
                  if (done) {
                    src = undefined;
                    ProviderRedaction.#closeByteStream(c);
                    return;
                  }
                  const bytes = ProviderRedaction.#chunkCopy(value);
                  if (bytes.byteLength === 0) continue; // byte streams reject empty chunks
                  c.enqueue(bytes);
                  return;
                }
              } catch (e) {
                src = undefined;
                c.error(redactErrorChain(e, redact()));
              }
            },
            cancel(reason) {
              const rd = src;
              src = undefined;
              return rd?.cancel(reason).catch(() => {});
            },
          });
          return ProviderRedaction.#withMeta(
            new Response(okBody, {
              status: ProviderRedaction.#responseStatus(res.status),
              statusText: String(res.statusText ?? ''),
              headers: res.headers,
            }),
            res
          );
        }
        const headers = new Headers(res.headers);
        headers.delete('content-length'); // body length changes with redaction
        headers.delete('content-encoding'); // text() already decoded it
        // Capture the redactor while the values are pinned; it alone keeps them, and only as
        // long as this response body is unread.
        // Keep the secret set (not a frozen redactor): credentials can rotate while the body is
        // pending, so the body is redacted with the union of these and the secrets current when
        // the read settles. One redactor over the union, never sequential passes.
        let held: string[] | undefined = [...new Set([...sent, ...this.#snapshotSecrets()])];
        const settle = (h: readonly string[]) => {
          const now = this.#snapshotSecrets();
          return createRedactor([...new Set([...h, ...now])]);
        };
        const r0 = settle(held);
        // A non-numeric status (a hostile or buggy fetch) would make `new Response` throw and
        // turn a delivered response into a transport error: keep its leading code, else 500.
        const resInit = {
          status: ProviderRedaction.#responseStatus(res.status),
          statusText: r0(String(res.statusText ?? '')),
          headers,
        };
        // Return the status now and redact the body lazily: buffering it first would hide a
        // 429/503 (proof of not-applied) from send tracking until the body finished, so a
        // cancel while the body is pending would wrongly report an unknown outcome.
        // Read through an explicit reader so cancel() can abort a pending read: once text()
        // locks the body, body.cancel() rejects and the stalled read (and r) would stay alive.
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined = res.body.getReader();
        const body = ProviderRedaction.#byteStream({
          async pull(c) {
            const rd = reader as ReadableStreamDefaultReader<Uint8Array>;
            const h = held as string[];
            let red: ((t: string) => string) | undefined;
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
              red = settle(h);
              const out = new TextEncoder().encode(ProviderRedaction.#redactBody(raw, red));
              if (out.byteLength > 0) c.enqueue(out); // byte streams reject empty chunks
              ProviderRedaction.#closeByteStream(c);
            } catch (e) {
              // Keep the status (retry / not-found classification): the body read rejects instead.
              if (reader !== undefined) c.error(redactErrorChain(e, red ?? settle(h)));
            } finally {
              reader = undefined;
              held = undefined;
            }
          },
          cancel(reason) {
            const rd = reader;
            reader = undefined;
            held = undefined;
            return rd?.cancel(reason).catch(() => {});
          },
        }); // demand-driven: an unread body never reads the transport
        return ProviderRedaction.#withMeta(new Response(body, resInit), res);
      } finally {
        if (pinned) this.#releasePins(pinned);
      }
    };
  }
  /**
   * A demand-driven body stream that keeps BYOB reader support (`getReader({ mode: 'byob' })`)
   * where byte streams exist, falling back to a default stream elsewhere.
   */
  static #byteStream(source: UnderlyingDefaultSource<Uint8Array>): ReadableStream<Uint8Array> {
    try {
      return new ReadableStream({ ...source, type: 'bytes' } as never, { highWaterMark: 0 });
    } catch {
      return new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });
    }
  }
  /** Close a (byte) stream; a pending BYOB read resolves only via respond(0). */
  static #closeByteStream(c: ReadableStreamDefaultController<Uint8Array>): void {
    c.close();
    (c as { byobRequest?: { respond(n: number): void } | null }).byobRequest?.respond(0);
  }
  /** A byte stream detaches enqueued buffers and rejects non-views: enqueue a private copy. */
  static #chunkCopy(chunk: unknown): Uint8Array {
    if (ArrayBuffer.isView(chunk))
      return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice();
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk.slice(0));
    throw new TypeError('Response body chunk is not an ArrayBuffer or ArrayBufferView');
  }
  /** Keep the original response's `url`, `redirected` and `type` on the rewrapped one. */
  static #withMeta(out: Response, res: Response): Response {
    // Transport-pool call timing (queuedMs / serverMs) is keyed on the response object.
    copyCallTiming(res, out);
    for (const k of ['url', 'redirected', 'type'] as const) {
      try {
        const v = (res as any)[k];
        if (v !== undefined && (out as any)[k] !== v)
          Object.defineProperty(out, k, { value: v, enumerable: true });
      } catch {
        /* metadata is best-effort */
      }
    }
    // `clone()` copies internal state only: carry the metadata onto clones too.
    try {
      const clone = out.clone;
      Object.defineProperty(out, 'clone', {
        value: () => ProviderRedaction.#withMeta(clone.call(out), res),
        configurable: true,
      });
    } catch {
      /* metadata is best-effort */
    }
    return out;
  }
  static #responseStatus(s: unknown): number {
    const n = typeof s === 'number' ? s : Number.parseInt(String(s), 10);
    return Number.isInteger(n) && n >= 200 && n <= 599 ? n : 500;
  }
  /** Redaction variants of every Authorization value a request carries (Request input and init). */
  static #authorizationIn(input: any, init?: any): string[] {
    const out: string[] = [];
    const scan = (h: unknown) => {
      try {
        if (!h) return;
        const v = new Headers(h as any).get('authorization');
        if (v)
          for (const x of ProviderRedaction.#secretVariants(v)) if (!out.includes(x)) out.push(x);
      } catch {
        /* malformed headers: the transport refuses the request */
      }
    };
    if (typeof Request !== 'undefined' && input instanceof Request) scan(input.headers);
    scan(init?.headers);
    return out;
  }
  #takeSendTimeSecrets(input: unknown, init: unknown): readonly string[] {
    const key = ProviderRedaction.#captureKey(input, init);
    if (!key) return [];
    const v = this.#sendTimeSecrets.get(key) ?? [];
    this.#sendTimeSecrets.delete(key);
    return v;
  }
  #snapshotSecrets(): string[] {
    try {
      return this.#secrets().filter((x): x is string => typeof x === 'string' && x.length > 0);
    } catch {
      return [];
    }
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
        return JSON.stringify(r(REDACTED));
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
        return r(REDACTED);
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
    const keep: Record<string, unknown> = { detail: r(REDACTED) };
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
  /**
   * Malformed headers (e.g. a provider value with a control character, or a name that embeds
   * a credential) are refused with a fixed message and no cause: the platform's validation
   * error would quote them verbatim, and they cannot be matched as known values.
   */
  #providerValuesIn(input: any, init?: any): string[] {
    const known = this.#knownProviderSecrets();
    const out: string[] = [];
    const scan = (h: unknown) => {
      try {
        if (!h) return;
        new Headers(h as any).forEach((v) => {
          for (const x of ProviderRedaction.#secretVariants(v))
            if (known.includes(x) && !out.includes(x)) out.push(x);
        });
      } catch {
        throw new TypeError('invalid header name or value; request refused');
      }
    };
    if (input instanceof Request) scan(input.headers);
    scan(init?.headers);
    return out;
  }
}
