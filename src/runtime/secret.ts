/**
 * Opaque holder for a credential (OAuth client secret, basic-auth password, mTLS private
 * key, key passphrase, …).
 *
 * The value lives in a `#private` field and the instance is frozen. Every way of turning
 * the object into text — `String()`, template literals, `JSON.stringify`, `util.inspect`
 * / `console.log` — yields `[REDACTED]`. The only way to read the value is `reveal()`,
 * and the SDK calls it only where the credential is actually sent (token request, Basic
 * header, TLS agent setup). The "reveal() allowlist" test in `tests/secret.test.ts` enforces that.
 *
 * The class cannot be subclassed (the constructor rejects `new.target !== Secret`), and
 * the class and its prototype are frozen, so neither a subclass nor a monkey-patch can
 * replace the redaction hooks. The redaction hooks never read the value, so a `Proxy`
 * around a `Secret` still redacts; `reveal()` through a Proxy throws, because the
 * `#private` brand check fails on the proxy. Each instance also carries the hooks and
 * `reveal` as non-writable, non-configurable own properties, so Proxy invariants stop a
 * `get` trap from substituting them (e.g. returning a bound `reveal` as `toJSON`). A
 * handler that holds the target and explicitly calls its public `reveal()` is outside
 * this guarantee — that is an intentional read, like any other `reveal()` call.
 *
 * Same design as `Secret` in `@camunda8/sdk` (camunda/camunda-8-js-sdk#917).
 */
const REDACTED = '[REDACTED]';

export class Secret {
  readonly #value: string;

  constructor(value: string) {
    if (new.target !== SEALED_SECRET) {
      throw new TypeError('Secret cannot be subclassed');
    }
    if (typeof value !== 'string') {
      throw new TypeError('Secret value must be a string');
    }
    this.#value = value;
    // Pin the redaction hooks and reveal() as non-writable, non-configurable own
    // properties. Proxy invariants then force any `get` trap to return exactly these
    // functions, so a Proxy cannot substitute e.g. `toJSON` with a bound `reveal`.
    const proto = Secret.prototype as unknown as Record<PropertyKey, unknown>;
    // Built here, not at module level: a top-level `Symbol.toPrimitive` read counts as a
    // side effect and would keep this module in every bundle (tree-shaking budget).
    const pinnedKeys: readonly PropertyKey[] = [
      'reveal',
      'toString',
      'toJSON',
      Symbol.toPrimitive,
      Symbol.for('nodejs.util.inspect.custom'),
    ];
    for (const key of pinnedKeys) {
      Object.defineProperty(this, key, {
        value: proto[key],
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
    Object.freeze(this);
  }

  /** Return the credential. Call this only at the point the credential is sent. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  /** True for this SDK's `Secret` and for any structurally compatible secret holder. */
  static isSecret(value: unknown): value is SecretLike {
    return isSecretLike(value);
  }
}

/**
 * Install the `util.inspect` hook, then freeze the class and its prototype, at module
 * load. Both happen in this `@__PURE__` call, whose result is referenced only from the
 * constructor, so bundlers can drop the module when `Secret` is unused. Bare top-level
 * `Object.freeze` statements, or a `[Symbol.for(...)]` computed method key in the class
 * body, count as side effects and kept `Secret` in every bundle (tree-shaking budget).
 */
function sealSecret(cls: typeof Secret): typeof Secret {
  // Node's util.inspect honours this symbol; elsewhere it is an inert symbol-keyed method.
  Object.defineProperty(cls.prototype, Symbol.for('nodejs.util.inspect.custom'), {
    value: function inspect(): string {
      return REDACTED;
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
  Object.freeze(cls.prototype);
  return Object.freeze(cls);
}
const SEALED_SECRET = /* @__PURE__ */ sealSecret(Secret);

/**
 * Structural shape of a secret holder. Accepting this (rather than only this module's
 * class) lets a `Secret` created by another package — e.g. `@camunda8/sdk` — be handed
 * over without ever being turned into a plain string in between.
 */
export interface SecretLike {
  reveal(): string;
}

export function isSecretLike(value: unknown): value is SecretLike {
  return (
    value instanceof Secret ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as { reveal?: unknown }).reveal === 'function')
  );
}

/**
 * Hydration-time unwrap of a configuration input that may be a plain string or a secret
 * holder. Used only while hydrating; the result is wrapped again before it outlives it.
 * @internal
 */
export function secretInputToString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (isSecretLike(value)) {
    const v = value.reveal();
    return typeof v === 'string' ? v : String(v);
  }
  return String(value);
}

/**
 * Non-reversible digest of a secret holder's value, for comparing configurations (e.g. the
 * Falcon selection key) without the plaintext ever leaving this module.
 * cyrb53: fast 53-bit non-cryptographic hash; never logged, only compared in memory.
 * @internal
 */
export function secretDigest(value: SecretLike): string {
  const raw = value.reveal();
  const str = typeof raw === 'string' ? raw : String(raw);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
