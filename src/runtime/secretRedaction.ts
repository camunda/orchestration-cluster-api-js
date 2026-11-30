/**
 * Redaction of known secret values from foreign text (error messages, names, codes).
 *
 * Shared by the token-request boundary (`auth.ts`) and HTTP telemetry (`telemetry.ts`), so a
 * secret is recognised in the same encodings everywhere. Never throws for any input string.
 */

export const REDACTED = '[REDACTED]';

/**
 * How many layers of JSON string escaping are recognised (`JSON.stringify` applied repeatedly,
 * e.g. a serialized body embedded in a serialized error). Deeper layers are rare; past this
 * depth the field-name patterns below remain as a fallback.
 */
export const MAX_JSON_ESCAPE_DEPTH = 5;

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
  // Longest first, so a longer form is not partially consumed by a shorter one it contains.
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Replace every recognised form of each secret in `text`, then cut any surviving
 * `client_secret` form field or (possibly multiply escaped) JSON member. Never throws.
 */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let v = typeof text === 'string' ? text : '';
  for (const s of secrets) {
    if (typeof s !== 'string' || !s) continue;
    for (const f of secretForms(s)) v = v.split(f).join(REDACTED);
  }
  return v
    .replace(/(client_secret=)[^&\s]*/gi, `$1${REDACTED}`)
    .replace(/("client_?secret"\s*:\s*")(?:[^"\\]|\\.)*"/gi, `$1${REDACTED}"`)
    .replace(
      /((\\+)"client_?secret\2"\s*:\s*\2")(?:(?!\2").)*\2"/gi,
      (_m, prefix: string, bs: string) => `${prefix}${REDACTED}${bs}"`
    );
}
