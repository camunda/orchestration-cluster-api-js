// Telemetry Phase 1: hook-based lightweight instrumentation

import { basicCredentialVariants } from './basicCredentials';
import { liveClock } from './clock';
import type { Logger } from './logger';
import { OPERATION_KEY_HEADER } from './operationKeyHeader';
import { redactProbeSecrets } from './probeSecrets';
import { createRedactor } from './secretRedaction';
import { recheckSendGuard } from './sendTracking';
import type { SupportLogger } from './supportLogger';

export interface TelemetryHooks {
  beforeRequest?(e: TelemetryHttpStartEvent): void;
  afterResponse?(e: TelemetryHttpEndEvent): void;
  requestError?(e: TelemetryHttpErrorEvent): void;
  authStart?(e: TelemetryAuthStartEvent): void;
  authSuccess?(e: TelemetryAuthSuccessEvent): void;
  authError?(e: TelemetryAuthErrorEvent): void;
  retry?(e: TelemetryRetryEvent): void; // generic retry/backoff (currently OAuth)
}

export interface TelemetryOptionsInternal {
  hooks?: TelemetryHooks;
  correlation?: () => string | undefined; // provider for correlation id
  logger?: Logger; // optional, only used for trace mirroring
  mirrorToLog?: boolean; // if true, emit trace level log.code events
  supportLogger?: SupportLogger; // unconditional sink (even when main log level filters)
  /** Configured credentials (e.g. the OAuth client secret) redacted from error messages. */
  knownSecrets?: () => (string | undefined)[];
  /**
   * Credentials an inner auth layer recorded for this request (e.g. `authProvider` header
   * values in custom headers {@link headerSecrets} does not recognize). The
   * bounded known-secret window may already have evicted them under concurrency (#1013).
   */
  requestSecrets?: (input: unknown) => readonly string[];
}

interface BaseEvt {
  ts: number;
  correlationId?: string;
  requestId: string;
  /**
   * The W3C `traceparent` header the request carried, if any (HTTP events only). Lets a
   * tracing bridge — e.g. the `/effect` client — attach the event to the span that sent it.
   */
  traceparent?: string;
  /**
   * The SDK-internal operation key (`x-camunda-sdk-operation-key` header) the request carried, if
   * any (HTTP events only). Set by the `/effect` client to tie HTTP events to the operation
   * that sent them independently of tracing; it is removed before the request is sent.
   */
  operationKey?: string;
}

export interface TelemetryHttpStartEvent extends BaseEvt {
  type: 'http.start';
  method: string;
  url: string;
  attempt: number;
}
export interface TelemetryHttpEndEvent extends BaseEvt {
  type: 'http.end';
  method: string;
  url: string;
  attempt: number;
  status: number;
  durationMs: number;
}
export interface TelemetryHttpErrorEvent extends BaseEvt {
  type: 'http.error';
  method: string;
  url: string;
  attempt: number;
  errorKind: 'network' | 'abort';
  message: string;
  durationMs: number;
}
export interface TelemetryAuthStartEvent {
  type: 'auth.start';
  ts: number;
  correlationId?: string;
  audience: string;
  endpoint: string;
  cache: boolean;
}
export interface TelemetryAuthSuccessEvent {
  type: 'auth.success';
  ts: number;
  correlationId?: string;
  audience: string;
  endpoint: string;
  cached: boolean;
  durationMs: number;
  expiresInSec: number;
  scopes?: string[];
}
export interface TelemetryAuthErrorEvent {
  type: 'auth.error';
  ts: number;
  correlationId?: string;
  audience: string;
  endpoint: string;
  durationMs: number;
  status?: number;
  message: string;
}
export interface TelemetryRetryEvent {
  type: 'retry';
  ts: number;
  correlationId?: string;
  attempt: number;
  nextDelayMs: number;
  reason: string;
  /** `auth`: OAuth token fetch. `http`: an SDK operation's HTTP retry. */
  domain: 'auth' | 'http';
  /** The retried SDK operation (`domain: 'http'` only). */
  operationId?: string;
}

export type TelemetryHttpEvent =
  TelemetryHttpStartEvent | TelemetryHttpEndEvent | TelemetryHttpErrorEvent;
export type TelemetryAuthEvent =
  TelemetryAuthStartEvent | TelemetryAuthSuccessEvent | TelemetryAuthErrorEvent;
export type TelemetryRetryDomainEvent = TelemetryRetryEvent;

// Shallow URL redaction: strip query parameter values
function redactUrl(u: string): string {
  try {
    const url = new URL(u);
    // Userinfo (`https://user:password@host`) is a credential: never report it.
    url.username = '';
    url.password = '';
    if (url.searchParams && Array.from(url.searchParams.keys()).length) {
      const keys = Array.from(new Set(Array.from(url.searchParams.keys())));
      url.search = keys.length ? `?${keys.map((k) => k).join('&')}` : '';
    }
    return url.toString();
  } catch {
    return u;
  }
}

/**
 * Whether a body field name denotes a credential.
 *
 * The name is normalised first (lower-cased, with `_`, `-`, `.` and whitespace removed), so
 * `client_secret`, `Client-Secret`, `clientSecret` and `CLIENT.SECRET` are one name. A name is
 * a credential when it contains a credential word (`password`, `passphrase`, `secret`,
 * `credential`, `assertion`, `apikey`, `privatekey`, `authorization`, `bearer`, `cookie`) or
 * ends in `token`. Matching is deliberately broad: masking a value that was not a credential
 * costs a little diagnostic text, while a missed credential is a leak. A bare `key` is not
 * matched, since entity keys (`processDefinitionKey`) are everywhere in the API.
 */
const SECRET_FIELD_WORDS = [
  'password',
  'passwd',
  'passphrase',
  'secret',
  'credential',
  'assertion',
  'apikey',
  'privatekey',
  'authorization',
  'bearer',
  'cookie',
];

const BODY_REDACTED = '[redacted]';

function isSecretBodyField(name: string): boolean {
  const n = name.toLowerCase().replace(/[\s_.-]/g, '');
  return /tokens?$/.test(n) || SECRET_FIELD_WORDS.some((w) => n.includes(w));
}

/**
 * How deep a structure carried inside a string value (JSON in a JSON string, a form in a form
 * value, ...) is unwrapped. Past this a parseable structure is masked whole instead of read.
 */
const MAX_EMBEDDED_DEPTH = 4;

/**
 * Bounds on request-body inspection (secret discovery and previews). A body larger than
 * `MAX_BODY_INSPECT_BYTES`, nested deeper than `MAX_BODY_INSPECT_DEPTH`, with more than
 * `MAX_BODY_INSPECT_NODES` values, or taking longer than `MAX_BODY_INSPECT_MS` to walk is not
 * inspected: it is reported as uninspected, so a failure's error text is withheld and its
 * preview omitted, rather than buffered or walked without limit.
 */
export const MAX_BODY_INSPECT_BYTES = 256 * 1024;
export const MAX_BODY_INSPECT_DEPTH = 64;
export const MAX_BODY_INSPECT_NODES = 20_000;
export const MAX_BODY_INSPECT_MS = 100;

/**
 * Decode a form name or value (`+` is a space). A malformed escape (`%FF` is not valid UTF-8)
 * throws, and the throw is deliberately not caught here: falling back to the raw text would
 * judge an encoded name (`client_%73ecret%FF`) against the credential words and miss it, and
 * would skip a structure held in a value. It propagates to the preview's error handler, so the
 * body is omitted.
 */
function decodeFormComponent(raw: string): string {
  return decodeURIComponent(raw.replace(/\+/g, ' '));
}

/**
 * A well-formed `application/x-www-form-urlencoded` body: every `&`-separated pair is
 * `name=value`, with a non-empty name, and both made only of the characters a form encoder
 * emits (letters, digits, `*-._~!'()`, `+` for a space, and `%XX` escapes). Because a value
 * must be percent-encoded, a raw `&` always starts the next pair, so for such a body the
 * pair boundaries are known rather than guessed; anything else (a raw space, quote, `=`,
 * newline, a stray `&`, ...) means the text did not come from a form encoder, and its
 * boundaries are not known. Built from alternatives that cannot match the same character, so
 * matching is linear in the length of the text.
 */
const FORM_CHAR = "(?:[A-Za-z0-9*\\-._~!'()+]|%[0-9A-Fa-f]{2})";
const WELL_FORMED_FORM = new RegExp(
  `^${FORM_CHAR}+=${FORM_CHAR}*(?:&${FORM_CHAR}+=${FORM_CHAR}*)*$`
);

/**
 * Text that may be a JSON object or array: anything starting with `{` or `[`, except an
 * explicitly recognised bracketed label (`[redacted]`, `[INFO] ...`: a single word inside the
 * brackets, followed by whitespace or the end). Anything else bracket-leading, valid or not
 * (`[oops, {"password":...}]`), has unknown fields, so callers fail closed on malformed text
 * rather than treat it as an opaque string.
 */
const BRACKETED_LABEL = /^\[[A-Za-z][A-Za-z0-9_-]*\](?:\s|$)/;
function looksLikeJson(t: string): boolean {
  return t[0] === '{' || (t[0] === '[' && !BRACKETED_LABEL.test(t));
}

/** Parse JSON, or return `undefined` if the text is not valid JSON. */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Redact a string that is a value inside a parsed structure. If it is itself a parseable
 * structure (a JSON object or array, or a well-formed form encoding) its credential fields
 * are masked by name; any other string is returned unchanged.
 */
function redactEmbedded(value: string, depth: number): string {
  const text = value.trim();
  if (looksLikeJson(text)) {
    const parsed = tryParseJson(text);
    // Malformed JSON: its fields (and any credential among them) are unknown. Throwing makes
    // the caller omit the whole preview rather than log the text unredacted.
    if (parsed === null || typeof parsed !== 'object') throw new Error('unparseable embedded JSON');
    return depth >= MAX_EMBEDDED_DEPTH
      ? BODY_REDACTED
      : JSON.stringify(redactJsonValue(redactProbeSecrets(parsed), depth + 1));
  }
  if (value.includes('=') && WELL_FORMED_FORM.test(value)) {
    return depth >= MAX_EMBEDDED_DEPTH ? BODY_REDACTED : redactFormBody(value, depth + 1);
  }
  // Opaque text that still carries a JSON-like fragment (`[INFO] {"password":...}`,
  // `note: {...}`): a quoted key after a bracket means fields we cannot judge by name, so
  // fail closed and omit the preview rather than log the fragment verbatim.
  if (hasEmbeddedJsonKey(value) || mentionsSecretField(value))
    throw new Error('embedded JSON fragment or credential field in opaque text');
  return value;
}

/**
 * Opaque text that names a credential field followed by `=` or `:` (`note password=hunter2`,
 * `{'password': 'x'}`, `secret: x`): its value cannot be delimited, so callers fail closed.
 */
// A colon counts before anything but another colon or the end (`password: x`, `password:x`,
// `password:hunter2:tail`). A name preceded by `:` is still a candidate (`note:password=x`,
// `url=x:password:x`, `note:password:735291`). The only exemption is a value that is, as a
// whole, a probe identifier `<probe-kind>/<template-id>:<version>`
// (`validate-configuration/io.camunda:aws-credential:1`): a kind, a reverse-DNS namespace
// (at least one dot), a name and a numeric version, nothing else, and whose name is not itself a credential field.
const FIELD_ASSIGN = /(?<![A-Za-z0-9_.-])([A-Za-z][A-Za-z0-9_.-]{0,63})["']?\s*(?:=|:(?=[^:]))/g;
const PROBE_IDENTIFIER =
  /^[a-z][a-z0-9-]{0,63}\/[a-z][a-z0-9_-]{0,63}(?:\.[a-z][a-z0-9_-]{0,63}){1,8}:([A-Za-z][A-Za-z0-9_.-]{0,127}):\d{1,9}$/;
function isSecretProbeName(name: string): boolean {
  if (!name.includes('-')) return isSecretBodyField(name);
  const rest = name.split('-').filter((seg) => !/^credentials?$/i.test(seg));
  return rest.length > 0 && isSecretBodyField(rest.join('-'));
}
function mentionsSecretField(value: string): boolean {
  // A probe identifier is exempt only when its name is a kebab-case template name whose only
  // credential word is the `credential(s)` noun (`aws-credential`). Any other credential name,
  // hyphenated or not (`.../io.camunda:password:735291`, `x/a.b:clientSecret:1`,
  // `x/a.b:client-secret:1`, `api-key`, `private-key`), still names a credential and fails closed.
  const probe = PROBE_IDENTIFIER.exec(value.trim());
  if (probe) return isSecretProbeName(probe[1]);
  for (const m of value.matchAll(FIELD_ASSIGN)) {
    if (isSecretBodyField(m[1])) return true;
  }
  return false;
}

/**
 * A `{` or `[` later followed by a quoted name and a colon (escaped quotes included). Linear:
 * one search for the first bracket, one for a quote-colon after it.
 */
function hasEmbeddedJsonKey(value: string): boolean {
  const open = value.search(/[{[]/);
  return open >= 0 && /"\s*:/.test(value.slice(open));
}

/**
 * Mask the credential fields of a well-formed form body (see `WELL_FORMED_FORM`). A value
 * that is itself a parseable structure is redacted by the same rules and written back encoded.
 */
function redactFormBody(body: string, depth: number): string {
  return body
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const rawName = pair.slice(0, eq);
      if (isSecretBodyField(decodeFormComponent(rawName))) return `${rawName}=${BODY_REDACTED}`;
      const value = decodeFormComponent(pair.slice(eq + 1));
      const inner = redactEmbedded(value, depth);
      return inner === value ? pair : `${rawName}=${encodeURIComponent(inner)}`;
    })
    .join('&');
}

/** Mask the credential fields anywhere in a parsed JSON value. */
function redactJsonValue(value: unknown, depth: number, nesting = 0): unknown {
  if (typeof value === 'string') return redactEmbedded(value, depth);
  if (value === null || typeof value !== 'object') return value;
  // Past the nesting cap the subtree is masked whole rather than walked.
  if (nesting >= MAX_BODY_INSPECT_DEPTH) return BODY_REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactJsonValue(v, depth, nesting + 1));
  // A null prototype: `JSON.parse` can produce an own `__proto__` key, which a plain object
  // would take as a prototype assignment and silently drop.
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSecretBodyField(k) ? BODY_REDACTED : redactJsonValue(v, depth, nesting + 1);
  }
  return out;
}

/** The media type of a Content-Type header value, or `unknown` if it is not one. Parameters are dropped. */
function mediaTypeOf(contentType: string | null | undefined): string {
  const base = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return base.length <= 100 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(base)
    ? base
    : 'unknown';
}

/** What the preview says in place of a body whose structure cannot be trusted. */
function omittedPreview(body: string, contentType: string | null | undefined): string {
  const bytes =
    typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(body).length : body.length;
  return `[body preview omitted: ${bytes} bytes, content-type=${mediaTypeOf(contentType)}]`;
}

/**
 * Redact credential values from an HTTP body preview.
 *
 * The silly-level previews log request and response bodies, and the OAuth token request runs
 * through this same wrapped fetch — so without this the preview carried `client_secret=…` and
 * the token endpoint's `access_token`. The level is opt-in and warned about, but "a secret must
 * not appear in logs" is unconditional, so redact at the source rather than relying on the
 * warning.
 *
 * The rule is structural, with no guessing of where a credential value ends. A body that
 * parses as a JSON object or array, or is a well-formed form encoding, is logged with every
 * credential field masked whole by its name (at any depth, and inside any string value that
 * is itself such a structure). Any other body — free text, JSON cut off by truncation, raw
 * multipart text, a bare JSON scalar — is not logged: the preview carries only its byte length
 * and media type. So is a form with a percent-escape that does not decode, and a structure
 * that fails to redact for any other reason: the preview becomes a placeholder.
 *
 * Not covered, by the nature of the encoding: a credential held in a string under a
 * non-credential field name (`{"note":"my password is hunter2"}`), and a form whose
 * unencoded `&` is followed by text that happens to read as `name=value`, which is
 * indistinguishable from a second field.
 */
export function redactBodyPreview(body: string, contentType?: string | null): string {
  if (!body) return body;
  if (body.length > MAX_BODY_INSPECT_BYTES) return omittedPreview(body, contentType);
  try {
    const trimmed = body.trim();
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      const parsed = tryParseJson(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return JSON.stringify(redactJsonValue(redactProbeSecrets(parsed), 0));
      }
    } else if (WELL_FORMED_FORM.test(body)) {
      return redactFormBody(body, 0);
    }
    return omittedPreview(body, contentType);
  } catch {
    // Never let redaction failure hand the caller the unredacted body.
    return '[body preview omitted: redaction failed]';
  }
}

/** A header's value from any of the shapes `fetch` accepts, or from a Request's headers. */
function headerValue(headers: unknown, name: string): string | undefined {
  try {
    if (!headers) return undefined;
    if (typeof (headers as Headers).get === 'function') {
      return (headers as Headers).get(name) ?? undefined;
    }
    const wanted = name.toLowerCase();
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted) return String(pair[1]);
      }
      return undefined;
    }
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === wanted) return String(v);
    }
  } catch {
    /* an unreadable header is an unknown media type */
  }
  return undefined;
}

let globalRequestCounter = 0;

/** Credential-bearing request headers whose values must never reach telemetry or logs. */
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key'];

/**
 * Credentials carried in request headers (init headers and a Request's own headers): each full
 * value, the token after an auth scheme, and for Basic auth the decoded `user:pass` and password.
 */
function headerSecrets(input: unknown, init: RequestInit | undefined): string[] {
  const out: string[] = [];
  const sources: unknown[] = [init?.headers];
  if (typeof Request !== 'undefined' && input instanceof Request) sources.push(input.headers);
  for (const src of sources) {
    for (const name of CREDENTIAL_HEADERS) {
      const v = headerValue(src, name);
      if (!v) continue;
      out.push(v);
      const m = /^\s*(\S+)\s+(.+?)\s*$/.exec(v);
      if (!m) continue;
      out.push(m[2]);
      if (m[1].toLowerCase() === 'basic') {
        out.push(...basicCredentialVariants(m[2], false));
      }
    }
  }
  return out;
}

/** Outcome of inspecting a request body for credentials. */
interface BodyInspection {
  secrets: string[];
  /** False when the body could not be fully inspected (opaque, malformed, or over a bound). */
  complete: boolean;
}

class InspectionIncomplete extends Error {}

/**
 * Values of secret-named fields (e.g. `client_secret`) in a form or JSON request body, found at
 * any depth: nested objects, arrays, and strings that are themselves JSON or form encodings.
 * A secret-named field whose value is a structure contributes every string inside it.
 *
 * `complete` is false when the body's content is not known: an opaque body (Blob, File,
 * ArrayBuffer, typed array, stream), text that is neither JSON nor a well-formed form, JSON
 * that does not parse, or a body over the byte, depth, value-count or time bound. Such a body
 * may carry a credential this function cannot find. Never throws.
 */
function inspectRequestBody(body: unknown): BodyInspection {
  const out: string[] = [];
  let nodes = 0;
  let bytes = 0;
  const deadline = liveClock.now() + MAX_BODY_INSPECT_MS;
  const budget = (depth: number, size = 0): void => {
    bytes += size;
    if (
      ++nodes > MAX_BODY_INSPECT_NODES ||
      depth > MAX_BODY_INSPECT_DEPTH ||
      bytes > MAX_BODY_INSPECT_BYTES * 4 ||
      ((nodes & 255) === 0 && liveClock.now() > deadline)
    )
      throw new InspectionIncomplete();
  };
  const all = (v: unknown, depth: number): void => {
    budget(depth);
    if (typeof v === 'string') {
      if (v) out.push(v);
    } else if (typeof v === 'number' || typeof v === 'bigint') {
      // A numeric credential (`{"password":735291}`) is not collected as a string secret
      // (redacting every occurrence of a short number would mangle unrelated text): the body's
      // credential is unknown to the redactor, so the error text must be withheld.
      throw new InspectionIncomplete();
    } else if (Array.isArray(v)) for (const x of v) all(x, depth + 1);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) all(x, depth + 1);
  };
  const text = (t0: string, depth: number, topLevel: boolean): void => {
    budget(depth, t0.length);
    if (t0.length > MAX_BODY_INSPECT_BYTES) throw new InspectionIncomplete();
    const t = t0.trim();
    if (looksLikeJson(t)) {
      const parsed = tryParseJson(t);
      if (parsed !== undefined) walk(parsed, depth + 1);
      // Malformed JSON at any depth: unknown content (it may hold a credential field).
      else throw new InspectionIncomplete();
    } else if (t.includes('=') && WELL_FORMED_FORM.test(t)) {
      // URLSearchParams silently tolerates invalid UTF-8 escapes (`%FF`), which would hide
      // structure; decoding every component first makes such a body uninspected (throws).
      for (const pair of t.split('&')) {
        const eq = pair.indexOf('=');
        decodeFormComponent(pair.slice(0, eq));
        decodeFormComponent(pair.slice(eq + 1));
      }
      walk(new URLSearchParams(t), depth + 1);
    } else if (topLevel ? t.length > 0 : hasEmbeddedJsonKey(t) || mentionsSecretField(t)) {
      // Free text at the top, or an embedded string carrying a JSON fragment or a credential
      // field name: its structure (and any credential in it) is unknown.
      throw new InspectionIncomplete();
    }
  };
  const walk = (v: unknown, depth: number): void => {
    budget(depth);
    if (typeof v === 'string') {
      text(v, depth, false);
    } else if (
      v instanceof URLSearchParams ||
      (typeof FormData !== 'undefined' && v instanceof FormData)
    ) {
      for (const [k, x] of (v as any).entries()) {
        // A File/Blob entry's content is not read: the body is not fully known.
        if (typeof x !== 'string') throw new InspectionIncomplete();
        budget(depth + 1, x.length);
        if (isSecretBodyField(String(k))) {
          if (x) out.push(x);
        } else walk(x, depth + 1);
      }
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (isSecretBodyField(k)) all(x, depth + 1);
        else walk(x, depth + 1);
      }
    }
  };
  try {
    if (typeof body === 'string') text(body, 0, true);
    else if (
      body instanceof URLSearchParams ||
      (typeof FormData !== 'undefined' && body instanceof FormData)
    )
      walk(body, 0);
    else if (
      (typeof Blob !== 'undefined' && body instanceof Blob) ||
      body instanceof ArrayBuffer ||
      ArrayBuffer.isView(body) ||
      (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) ||
      (body !== null && typeof body === 'object' && Symbol.asyncIterator in (body as object))
    )
      return { secrets: out, complete: false };
    else if (
      body !== null &&
      typeof body === 'object' &&
      Object.getPrototypeOf(body) === Object.prototype
    )
      walk(body, 0);
    else if (body !== null && body !== undefined) return { secrets: out, complete: false };
  } catch {
    // Over a bound, or unreadable: unknown content.
    return { secrets: out, complete: false };
  }
  return { secrets: out, complete: true };
}

/** Reported instead of the error message when the request's body was not inspected for secrets. */
/**
 * The response status as reported to hooks and sinks: an integer HTTP status, or 0. A custom
 * fetch can return any value as `status`, including a string carrying a credential, and the
 * status reaches `afterResponse` and the logs before anything else sanitizes it. Never throws.
 */
function safeStatus(res: unknown): number {
  try {
    const s: unknown = (res as any)?.status;
    return typeof s === 'number' && Number.isInteger(s) && s >= 0 && s <= 999 ? s : 0;
  } catch {
    return 0;
  }
}

/**
 * Read at most `maxBytes` of a (cloned) Request's body as text, within `ms`. Returns undefined
 * if the body is larger, slower, or unreadable; the stream is cancelled so the clone's buffered
 * data is released promptly. Never throws.
 */
async function readBoundedText(
  req: Request,
  maxBytes: number,
  ms: number
): Promise<string | undefined> {
  const len = Number(req.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) return undefined;
  let clone: Request;
  try {
    clone = req.clone();
  } catch {
    return undefined;
  }
  const stream = clone.body;
  if (!stream) return '';
  const reader = stream.getReader();
  const deadline = liveClock.deadline(ms);
  const deadlineAt = liveClock.now() + ms;
  const timedOut = new Promise<'timeout'>((resolve) => {
    if (deadline.signal.aborted) resolve('timeout');
    else deadline.signal.addEventListener('abort', () => resolve('timeout'), { once: true });
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let ok = false;
  try {
    for (;;) {
      // Checked every iteration: a stream of always-ready (e.g. empty) chunks resolves in
      // microtasks, so the timer callback alone could never interrupt this loop.
      if (deadline.signal.aborted || liveClock.now() >= deadlineAt) break;
      const r = await Promise.race([reader.read(), timedOut]);
      if (r === 'timeout') break;
      if (r.done) {
        ok = true;
        break;
      }
      total += r.value.byteLength;
      if (total > maxBytes) break;
      chunks.push(r.value);
    }
  } catch {
    ok = false;
  } finally {
    deadline.dispose();
    // Release the clone's branch of the body whether or not it was read to the end.
    reader.cancel().catch(() => {});
  }
  if (!ok) return undefined;
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(buf);
}

const UNINSPECTED_BODY_MESSAGE =
  'request failed (error message withheld: request body could not be inspected for secrets)';

/**
 * The error message reported to telemetry hooks and log sinks. A user-supplied fetch can echo
 * the request (including a token request's `client_secret`) into its rejection, so secret body
 * values are redacted here, before any hook or sink sees the message. Never throws.
 */
function safeErrorMessage(e: any, secrets: readonly (string | undefined)[]): string {
  // The message and its cause chain (undici reports the real reason in `cause`), each redacted.
  // Error text is only ever taken from the error, never from the request body.
  const parts: string[] = [];
  // One snapshot of the secret set for the whole chain.
  const redact = createRedactor([...secrets]);
  const seen = new Set<unknown>();
  let cur: any = e;
  for (let i = 0; i < 4 && cur !== undefined && cur !== null && !seen.has(cur); i++) {
    seen.add(cur);
    let msg: string;
    try {
      const m: unknown = cur?.message;
      msg = typeof m === 'string' && m ? m : String(cur);
    } catch {
      msg = 'unreadable error thrown';
    }
    parts.push(redact(msg));
    try {
      cur = typeof cur === 'object' ? cur.cause : undefined;
    } catch {
      cur = undefined;
    }
  }
  return parts.join(' <- cause: ');
}

/**
 * Credentials a URL carries: userinfo and the values of query parameters whose names denote a
 * credential (same rule as body fields). Other query values (`page=1`, `sort=true`) are not
 * secrets, and redacting them would mangle unrelated text such as `127.0.0.1` in the error.
 * Never throws.
 */
function urlSecrets(u: string): string[] {
  const out: string[] = [];
  try {
    const url = new URL(u);
    for (const v of [url.username, url.password]) {
      if (v) {
        out.push(v);
        try {
          out.push(decodeURIComponent(v));
        } catch {
          /* raw form already added */
        }
      }
    }
    for (const [k, v] of url.searchParams.entries()) if (v && isSecretBodyField(k)) out.push(v);
  } catch {
    /* not a parseable URL */
  }
  return out;
}

/**
 * A header of an outbound request, as `fetch` would send it: when `init.headers` is given it
 * replaces the `Request`'s headers entirely, so the `Request` is consulted only without it.
 * Never throws.
 */
function readRequestHeader(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  name: string
): string | undefined {
  try {
    const h = init?.headers;
    if (h !== undefined && h !== null) {
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        return h.get(name) ?? undefined;
      }
      if (Array.isArray(h)) {
        const hit = h.find(([k]) => k.toLowerCase() === name);
        return hit ? hit[1] : undefined;
      }
      for (const [k, v] of Object.entries(h)) {
        if (k.toLowerCase() === name && typeof v === 'string') return v;
      }
      return undefined;
    }
    if (typeof Request !== 'undefined' && input instanceof Request) {
      return input.headers.get(name) ?? undefined;
    }
  } catch {
    /* unreadable headers */
  }
  return undefined;
}

/** The W3C `traceparent` header of an outbound request, if present. Never throws. */
function readTraceparent(input: RequestInfo | URL, init?: RequestInit): string | undefined {
  return readRequestHeader(input, init, 'traceparent');
}

// No-op fast path wrapper
export function wrapFetch(
  orig: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  opts: TelemetryOptionsInternal | undefined
) {
  if (!opts || (!opts.hooks && !opts.correlation && !opts.mirrorToLog)) return orig;
  const hooks = opts.hooks;
  const logger = opts.logger?.scope('telemetry');
  const mirror = !!opts.mirrorToLog && !!logger;
  function mirrorLog(evt: TelemetryHttpEvent) {
    if (!mirror) return;
    const opName = `${evt.method} ${evt.url}`;
    if (evt.type === 'http.end') {
      logger!.trace(() => [
        `op=${opName} http.end method=${evt.method} status=${(evt as TelemetryHttpEndEvent).status} url=${evt.url} attempt=${evt.attempt} duration=${(evt as TelemetryHttpEndEvent).durationMs}ms requestId=${evt.requestId}`,
      ]);
    } else if (evt.type === 'http.error') {
      const e = evt as TelemetryHttpErrorEvent;
      logger!.trace(() => [
        `op=${opName} http.error method=${e.method} url=${e.url} attempt=${e.attempt} kind=${e.errorKind} msg=${sanitize(e.message)} duration=${e.durationMs}ms requestId=${e.requestId}`,
      ]);
    } else if (evt.type === 'http.start') {
      logger!.trace(() => [
        `op=${opName} http.start method=${evt.method} url=${evt.url} attempt=${evt.attempt} requestId=${evt.requestId}`,
      ]);
    }
  }
  function sanitize(msg: string) {
    if (!msg) return '';
    return msg.replace(/\s+/g, ' ').slice(0, 300);
  }
  // One redactor per distinct configured secret set, reused across requests (building one
  // precomputes every variant, which is too costly to repeat per request).
  let cachedKey: string | undefined;
  let cachedRedactor: (s: string) => string = (x) => x;
  // The credentials a request actually carries: an inner wrapper may send a value (e.g. a
  // token refreshed away) the configured set no longer names, and previews are built before
  // that wrapper runs (#1013).
  function sentSecrets(input?: unknown, init?: RequestInit): string[] {
    let sent: string[] = [];
    try {
      sent = headerSecrets(input, init);
    } catch {
      /* malformed headers: the transport refuses the request */
    }
    try {
      sent.push(...(opts!.requestSecrets?.(input) ?? []));
    } catch {
      /* no recorded request secrets */
    }
    return sent;
  }
  // Redacts the given sent credentials together with the credentials configured *now*. Call
  // it again after awaiting the response: a credential rotated in the meantime must be
  // masked jointly with the sent one, or an overlapping value leaks its suffix (#1013).
  // True when a credential configured now was not among the given snapshot (fail closed).
  function newSecretsSince(snapshot: readonly string[]): boolean {
    try {
      const seen = new Set(snapshot);
      return (opts!.knownSecrets?.() ?? []).some(
        (k) => typeof k === 'string' && k.length > 0 && !seen.has(k)
      );
    } catch {
      return true;
    }
  }
  function configuredRedactor(sent: readonly string[]): (s: string) => string {
    try {
      // De-duplicated, so a request whose sent values are already configured reuses the
      // cached redactor instead of rebuilding one per request.
      const known = [
        ...new Set(
          [...(opts!.knownSecrets?.() ?? []), ...sent].filter(
            (k): k is string => typeof k === 'string' && k.length > 0
          )
        ),
      ];
      const key = JSON.stringify(known);
      if (key !== cachedKey) {
        cachedRedactor = known.length ? createRedactor(known) : (x) => x;
        cachedKey = key;
      }
      return cachedRedactor;
    } catch {
      return () => '[redacted]';
    }
  }
  return async function wrapped(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const attempt = (init as any)?.__camundaAttempt || 1; // future retry integration
    let method: string = 'GET';
    if (init?.method) method = init.method;
    else if (typeof Request !== 'undefined' && input instanceof Request && input.method)
      method = input.method; // fallback
    method = method.toUpperCase();
    let origUrl: string;
    if (typeof input === 'string') origUrl = input;
    else if (typeof URL !== 'undefined' && input instanceof URL) origUrl = input.toString();
    else if (typeof Request !== 'undefined' && input instanceof Request) origUrl = input.url;
    else origUrl = (input as any)?.url || input?.toString?.() || String(input);
    // Configured credentials (the OAuth client secret) are redacted by value from every string
    // this wrapper reports (URL, body and response previews), in all encodings.
    // Retain the send-time configured secrets too: a non-header credential (mTLS passphrase,
    // client secret) rotated while the request is pending may be echoed in the response (#1013).
    const sent = sentSecrets(input, init);
    try {
      for (const k of opts.knownSecrets?.() ?? []) if (typeof k === 'string' && k) sent.push(k);
    } catch {
      /* no configured secrets */
    }
    const configured = configuredRedactor(sent);
    const redactedUrl = configured(redactUrl(origUrl));
    const requestId = `r${(++globalRequestCounter).toString(36)}`;
    const correlationId = opts.correlation ? opts.correlation() : undefined;
    const traceparent = readTraceparent(input, init);
    const operationKey = readRequestHeader(input, init, OPERATION_KEY_HEADER);
    // biome-ignore lint/plugin: HTTP span start: duration must report real elapsed time; paired with the same source at both ends so the span stays internally consistent
    const start = Date.now();
    // Unsafe deep diagnostics: capture body when log level 'silly'. Only handles readily serializable bodies.
    let bodyPreview: string | undefined;
    try {
      const lvl = logger?.level?.();
      if (lvl === 'silly' && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
        let body: any = init?.body;
        if (body === undefined && typeof Request !== 'undefined' && input instanceof Request) {
          // The clone is read by bytes and time (`readBoundedText`): a body over the bound —
          // e.g. an upload — is not buffered for a preview, and the clone is released.
          const ct = (input as Request).headers.get('content-type') || '';
          if (/octet-stream/i.test(ct)) bodyPreview = '[binary body omitted]';
          else {
            const text = await readBoundedText(
              input as Request,
              MAX_BODY_INSPECT_BYTES,
              MAX_BODY_INSPECT_MS
            );
            if (text === undefined)
              bodyPreview = '[body preview omitted: body over inspection bound]';
            else if (/multipart\/form-data/i.test(ct)) {
              // Raw boundary-delimited text; parsed as FormData so the per-entry masking
              // below sees each field.
              try {
                body = await new Response(text, { headers: { 'content-type': ct } }).formData();
              } catch {
                bodyPreview = '[multipart body omitted]';
              }
            } else body = text;
          }
        }
        if (body !== undefined && body !== null) {
          // Text that still has to go through `redactBodyPreview`. The other previews below
          // are built here from structure (FormData entries) or carry no text (a size).
          let rawText: string | undefined;
          if (typeof body === 'string') rawText = body;
          else if (body instanceof URLSearchParams) rawText = body.toString();
          else if (typeof FormData !== 'undefined' && body instanceof FormData) {
            const entries: string[] = [];
            for (const [k, v] of (body as any).entries()) {
              // A FormData is already parsed: mask each entry by its name, before joining
              // (the joined string has no escaping, so it could not be parsed back). A string
              // value that is itself a structure is masked by the same rules.
              if (isSecretBodyField(String(k))) entries.push(`${k}=${BODY_REDACTED}`);
              else {
                const value =
                  typeof v === 'string' ? configured(redactEmbedded(v, 0)).slice(0, 200) : '[File]';
                entries.push(`${k}=${value}`);
              }
            }
            bodyPreview = configured(entries.join('&'));
          } else if (body instanceof Blob) {
            bodyPreview = `[Blob size=${(body as Blob).size}]`;
          } else if (body instanceof ArrayBuffer) {
            bodyPreview = `[ArrayBuffer byteLength=${(body as ArrayBuffer).byteLength}]`;
          } else if (body instanceof Uint8Array) {
            bodyPreview = `[Uint8Array length=${(body as Uint8Array).length}]`;
          } else if (typeof body === 'object') {
            try {
              rawText = JSON.stringify(body);
            } catch {
              bodyPreview = '[Unstringifiable object body]';
            }
          }
          // Redact before the size cap: truncating first would cut a structure out of
          // parseability and defeat the structural parse.
          if (rawText) {
            const contentType =
              headerValue(init?.headers, 'content-type') ??
              (typeof Request !== 'undefined' && input instanceof Request
                ? headerValue(input.headers, 'content-type')
                : undefined);
            bodyPreview = configured(redactBodyPreview(rawText, contentType));
          }
          if (bodyPreview && bodyPreview.length > 4000)
            bodyPreview = `${bodyPreview.slice(0, 4000)}…`;
        }
      }
    } catch {
      /* swallow body preview errors */
    }
    const startEvt: TelemetryHttpStartEvent = {
      type: 'http.start',
      ts: start,
      method,
      url: redactedUrl,
      attempt,
      requestId,
      correlationId,
      ...(traceparent ? { traceparent } : {}),
      ...(operationKey ? { operationKey } : {}),
    };
    try {
      hooks?.beforeRequest?.(startEvt);
      mirrorLog(startEvt);
      // `beforeRequest` may rotate credentials after the preview was redacted: a value that
      // overlaps a new one could leave its suffix exposed, so omit the preview then (#1013).
      if (bodyPreview && newSecretsSince(sent))
        bodyPreview = '[body preview omitted: credentials changed]';
      const preview = bodyPreview;
      if (preview && logger?.level?.() === 'silly') {
        logger!.silly(() => [
          `op=${method} ${redactedUrl} http.body requestId=${requestId} size=${preview.length} preview=${preview}`,
        ]);
      }
    } catch {
      /* swallow */
    }
    // Secrets the request carries. An init body is already in memory and is inspected now.
    // A Request's own body is a stream: it is never cloned or buffered for inspection (an
    // upload would be held in memory), so if such a request fails its secrets are unknown
    // and the error message is withheld. An init body overrides the Request's body, as in fetch().
    let secrets: (string | undefined)[] = [];
    let bodyUninspected = false;
    try {
      const reqBody: unknown = init?.body;
      if (reqBody === undefined || reqBody === null) {
        bodyUninspected =
          typeof Request !== 'undefined' && input instanceof Request && input.body !== null;
      } else {
        const inspected = inspectRequestBody(reqBody);
        secrets = inspected.secrets;
        bodyUninspected = !inspected.complete;
      }
    } catch {
      bodyUninspected = true;
    }
    secrets.push(...urlSecrets(origUrl));
    try {
      secrets.push(...headerSecrets(input, init));
    } catch {
      bodyUninspected = true;
    }
    try {
      secrets.push(...(opts.knownSecrets?.() ?? []));
    } catch {
      /* no configured secrets available */
    }
    try {
      // The body preview above may have awaited: re-check a job-command retry's lease cutoff
      // right before the transport, so the wait cannot let a stale retry through.
      recheckSendGuard(input);
      const res = await orig(input, init);
      // biome-ignore lint/plugin: HTTP span end: paired with the start read above, same source
      const end = Date.now();
      const status = safeStatus(res);
      const endEvt: TelemetryHttpEndEvent = {
        type: 'http.end',
        ts: end,
        method,
        url: redactedUrl,
        attempt,
        status,
        durationMs: end - start,
        requestId,
        correlationId,
        ...(traceparent ? { traceparent } : {}),
        ...(operationKey ? { operationKey } : {}),
      };
      try {
        hooks?.afterResponse?.(endEvt);
        mirrorLog(endEvt);
      } catch {
        /* swallow */
      }
      // Unsafe deep diagnostics: response body preview when level=silly
      try {
        if (logger?.level?.() === 'silly') {
          let respPreview: string | undefined;
          // Clone so we do not consume original body
          const cloned = res.clone();
          const ctype = cloned.headers.get('Content-Type') || '';
          let originalSize: number;
          if (/^(application\/json|text\/)/i.test(ctype)) {
            // Attempt text read for JSON or text
            try {
              const text = await cloned.text();
              originalSize = text.length;
              // The OAuth token endpoint answers on this path: redact before truncating.
              const safe = configuredRedactor(sent)(redactBodyPreview(text, ctype));
              respPreview = safe.slice(0, 4000);
              if (safe.length > 4000) respPreview += '…';
            } catch {
              respPreview = undefined;
            }
          } else if (/multipart\//i.test(ctype)) {
            respPreview = '[multipart body omitted]';
            // Release the unread clone: a pending tee() branch blocks cancelling the original.
            void cloned.body?.cancel().catch(() => undefined);
          } else if (/octet-stream|binary/i.test(ctype)) {
            respPreview = '[binary body omitted]';
            // Release the unread clone: a pending tee() branch blocks cancelling the original.
            void cloned.body?.cancel().catch(() => undefined);
          } else {
            // Fallback: attempt text anyway, may succeed
            try {
              const text = await cloned.text();
              if (text) {
                originalSize = text.length;
                const safe = configuredRedactor(sent)(redactBodyPreview(text, ctype));
                respPreview = safe.slice(0, 200); // shorter for unknown types
                if (safe.length > 200) respPreview += '…';
              }
            } catch {
              /* ignore */
            }
          }
          if (respPreview) {
            logger!.silly(() => [
              `op=${method} ${redactedUrl} http.response requestId=${requestId} status=${status} size=${originalSize} preview=${respPreview}`,
            ]);
          }
        }
      } catch {
        /* swallow response preview errors */
      }
      // Unconditional SupportLogger emission (if provided)
      try {
        const opName = `${endEvt.method} ${endEvt.url}`;
        opts.supportLogger?.log(
          `op=${opName} http.end method=${endEvt.method} status=${endEvt.status} url=${endEvt.url} attempt=${endEvt.attempt} durationMs=${endEvt.durationMs} requestId=${endEvt.requestId}`
        );
      } catch {
        /* ignore */
      }
      return res;
    } catch (e: any) {
      // biome-ignore lint/plugin: HTTP span end on the error path: paired with the start read above, same source
      const end = Date.now();
      const errEvt: TelemetryHttpErrorEvent = {
        type: 'http.error',
        ts: end,
        method,
        url: redactedUrl,
        attempt,
        errorKind: e?.name === 'AbortError' ? 'abort' : 'network',
        message: bodyUninspected ? UNINSPECTED_BODY_MESSAGE : safeErrorMessage(e, secrets),
        durationMs: end - start,
        requestId,
        correlationId,
        ...(traceparent ? { traceparent } : {}),
        ...(operationKey ? { operationKey } : {}),
      };
      try {
        hooks?.requestError?.(errEvt);
        mirrorLog(errEvt);
      } catch {
        /* swallow */
      }
      try {
        const opName = `${errEvt.method} ${errEvt.url}`;
        opts.supportLogger?.log(
          `op=${opName} http.error method=${errEvt.method} url=${errEvt.url} attempt=${errEvt.attempt} kind=${errEvt.errorKind} msg=${sanitize(errEvt.message)} durationMs=${errEvt.durationMs} requestId=${errEvt.requestId}`
        );
      } catch {
        /* ignore */
      }
      throw e;
    }
  };
}

// Simple correlation provider (Phase 1) used only when user passes manual withCorrelation
type CorrelationStore = { current?: string };
const store: CorrelationStore = {};
export function setCorrelation(id: string | undefined) {
  store.current = id;
}
export function getCorrelation() {
  return store.current;
}

// Utility exposed to client: runs function with correlation ID
export async function withCorrelation<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = store.current;
  store.current = id;
  try {
    return await fn();
  } finally {
    store.current = prev;
  }
}
