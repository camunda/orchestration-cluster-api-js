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
 * `#private` brand check fails on the proxy.
 *
 * Same design as `Secret` in `@camunda8/sdk` (camunda/camunda-8-js-sdk#917).
 */
const REDACTED = '[REDACTED]';

export class Secret {
  readonly #value: string;

  constructor(value: string) {
    if (new.target !== Secret) {
      throw new TypeError('Secret cannot be subclassed');
    }
    if (typeof value !== 'string') {
      throw new TypeError('Secret value must be a string');
    }
    this.#value = value;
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

  // Node's util.inspect honours this symbol; elsewhere it is an inert symbol-keyed method.
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED;
  }

  /** True for this SDK's `Secret` and for any structurally compatible secret holder. */
  static isSecret(value: unknown): value is SecretLike {
    return isSecretLike(value);
  }
}

Object.freeze(Secret.prototype);
Object.freeze(Secret);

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
