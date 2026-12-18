// Shared error-chain redaction walk (#1062).
//
// Sanitizes an error, its `cause` chain and `AggregateError` members against a string
// redactor. Errors that cannot be rewritten in place (frozen, read-only, user-defined
// subclasses with hooks or private state) are replaced by a sanitized plain-Error copy.
// Cycles and deep chains are bounded by a depth limit: past it, a redacted placeholder
// replaces the subtree, never the raw value.
import { REDACTED, redactDeep } from './secretRedaction';

/**
 * Redacts message/stack and nested causes (including string causes). Errors that cannot be
 * rewritten in place (frozen, read-only) are replaced by a sanitized copy keeping name/code.
 */
export function redactErrorChain(e: unknown, r: (t: string) => string, d = 0): unknown {
  // Primitive rejections (a numeric credential included) go through redactDeep.
  if (!e || typeof e !== 'object') return redactDeep(e, r);
  const cur: any = e;
  if (d >= 8) {
    // Beyond the depth limit: a redacted placeholder, never the raw subtree.
    const t: any = new Error(`${r(REDACTED)} [error chain truncated]`);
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
  // Non-string metadata (a numeric `code`, a numeric message) is redacted like any value.
  if (msg !== undefined) want.message = redactDeep(msg, r);
  if (name !== undefined) want.name = redactDeep(name, r);
  if (code !== undefined && (code === null || typeof code !== 'object')) {
    const c = redactDeep(code, r);
    if (c !== code) want.code = c;
  } else if (code !== undefined) want.code = redactDeep(code, r);
  // Aggregate members are kept (retry classification inspects them) and sanitized recursively.
  if (Array.isArray(errors)) {
    const next = errors.map((x) => redactErrorChain(x, r, d + 1));
    want.errors = next.every((x, i) => x === errors[i]) ? errors : next;
  } else if (errors !== undefined) {
    // A non-array `errors` (string, object, number) is sanitized like any other value.
    const safe = redactDeep(errors, r);
    if (safe !== errors) want.errors = safe;
  }
  if (stack !== undefined) want.stack = redactDeep(stack, r);
  if (cause !== undefined) want.cause = redactErrorChain(cause, r, d + 1);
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
  let ok = isBuiltinError(cur);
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
function isBuiltinError(e: object): boolean {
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
