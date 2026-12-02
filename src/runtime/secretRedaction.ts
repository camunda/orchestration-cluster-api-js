/**
 * Redaction of known secret values from foreign text (error messages, names, codes).
 *
 * Shared by the token-request boundary (`auth.ts`) and HTTP telemetry (`telemetry.ts`), so a
 * secret is recognised in the same encodings everywhere. Never throws for any input string.
 */

export const REDACTED = "[REDACTED]";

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
    // The decoded, form-normalized value (a lone surrogate becomes U+FFFD), as a fetch wrapper
    // that reports the parsed form field would show it.
    attempt(
      () =>
        new URLSearchParams(new URLSearchParams({ x: s }).toString()).get(
          "x",
        ) ?? "",
    ),
    // ...and that normalized value re-encoded, as a wrapper that URI-encodes the parsed field.
    attempt(() =>
      encodeURIComponent(
        s.replace(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
          "\uFFFD",
        ),
      ),
    ),
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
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

/** Field names whose value is cut from foreign text whatever the value is. */
const SECRET_NAMES =
  "client_?secret|password|passwd|passphrase|key_?passphrase";

/**
 * Replace every recognised form of each secret in `text`, then cut any surviving
 * `client_secret`/`password`/`passphrase` form field or (possibly multiply escaped) JSON member. Never throws.
 */
export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
): string {
  let v = typeof text === "string" ? text : "";
  // Forms of all secrets, longest first across secrets, so a short secret cannot partially
  // consume a longer one that contains it.
  const forms = new Set<string>();
  for (const s of secrets)
    if (typeof s === "string" && s)
      for (const f of secretForms(s)) forms.add(f);
  for (const f of [...forms].sort((a, b) => b.length - a.length))
    v = v.split(f).join(REDACTED);
  v = v
    .replace(
      new RegExp(`(\\b(?:${SECRET_NAMES})=)[^&\\s]*`, "gi"),
      `$1${REDACTED}`,
    )
    .replace(
      new RegExp(`("(?:${SECRET_NAMES})"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*"`, "gi"),
      `$1${REDACTED}"`,
    );
  return cutEscapedSecretMembers(v);
}

/**
 * Escaped (`\"client_secret\"`) members: the closing delimiter of an escaped value cannot be
 * found reliably (an embedded quote at a deeper escape depth looks like it), so everything after
 * the key is discarded. Linear scan, no backtracking.
 */
function cutEscapedSecretMembers(v: string): string {
  const key = new RegExp(`"(?:${SECRET_NAMES})`, "gi");
  let m: RegExpExecArray | null = key.exec(v);
  while (m) {
    if (m.index > 0 && v[m.index - 1] === "\\") {
      return `${v.slice(0, m.index + m[0].length)}${REDACTED}`;
    }
    m = key.exec(v);
  }
  return v;
}
