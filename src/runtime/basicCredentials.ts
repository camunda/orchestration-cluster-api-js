/**
 * Every decoding of a Basic credential payload that may appear in output: the byte-string
 * `atob()` form and the UTF-8 form (Node's Basic auth encodes `user:pass` as UTF-8, so a
 * non-ASCII password only matches its UTF-8 decoding), each with its user and password parts.
 */
export function basicCredentialVariants(payload: string, includeUser = true): string[] {
  const out: string[] = [];
  const addDecoded = (decoded: string) => {
    if (!decoded) return;
    for (const x of [decoded, ...splitPair(decoded, includeUser)])
      if (x && !out.includes(x)) out.push(x);
  };
  let bytes: string;
  try {
    if (typeof atob !== 'function') return out;
    bytes = atob(payload);
  } catch {
    return out; // not base64
  }
  addDecoded(bytes);
  try {
    if (typeof TextDecoder !== 'undefined') {
      const arr = Uint8Array.from(bytes, (c) => c.charCodeAt(0));
      addDecoded(new TextDecoder('utf-8', { fatal: true }).decode(arr));
    }
  } catch {
    /* not valid UTF-8: the byte-string form above is the only decoding */
  }
  return out;
}

function splitPair(decoded: string, includeUser: boolean): string[] {
  const i = decoded.indexOf(':');
  if (i < 0) return [];
  return includeUser ? [decoded.slice(0, i), decoded.slice(i + 1)] : [decoded.slice(i + 1)];
}
