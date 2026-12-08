/**
 * Linear-time text helpers that replace regexes CodeQL flags as polynomial ReDoS
 * (js/polynomial-redos) on caller-supplied input.
 */

const PEM_KINDS = ['', 'TRUSTED '] as const;

/**
 * Every complete `-----BEGIN [TRUSTED ]CERTIFICATE-----` ... `-----END [TRUSTED ]CERTIFICATE-----`
 * block in `pem`, in order. Same result as the global regex
 * `/-----BEGIN (TRUSTED )?CERTIFICATE-----[\s\S]+?-----END \1CERTIFICATE-----/g`
 * (incomplete blocks are ignored; the body is at least one character), in linear time.
 */
export function splitPemCertificates(pem: string | undefined): string[] {
  if (!pem) return [];
  const out: string[] = [];
  // Next BEGIN offset per kind (-1 = none left), re-searched only once `pos` passes it, so
  // each kind's BEGIN scan moves forward monotonically. Once no END marker of a kind exists at
  // or after some offset, none exists further on.
  const nextBegin = [-2, -2];
  const exhausted = [false, false];
  let pos = 0;
  while (pos < pem.length) {
    let best = -1;
    let kind = -1;
    for (let k = 0; k < PEM_KINDS.length; k++) {
      if (exhausted[k]) continue;
      if (nextBegin[k] !== -1 && nextBegin[k] < pos) {
        nextBegin[k] = pem.indexOf(`-----BEGIN ${PEM_KINDS[k]}CERTIFICATE-----`, pos);
      }
      const i = nextBegin[k];
      if (i === -1) {
        exhausted[k] = true;
        continue;
      }
      if (best === -1 || i < best) {
        best = i;
        kind = k;
      }
    }
    if (best === -1) break;
    const begin = `-----BEGIN ${PEM_KINDS[kind]}CERTIFICATE-----`;
    const end = `-----END ${PEM_KINDS[kind]}CERTIFICATE-----`;
    const e = pem.indexOf(end, best + begin.length + 1);
    if (e === -1) {
      exhausted[kind] = true;
      pos = best + 1;
      continue;
    }
    out.push(pem.slice(best, e + end.length));
    pos = e + end.length;
  }
  return out;
}

/** `s` without trailing `=` characters; same as `s.replace(/=+$/, '')`, in linear time. */
export function stripTrailingEquals(s: string): string {
  let n = s.length;
  while (n > 0 && s.charCodeAt(n - 1) === 61) n--;
  return n === s.length ? s : s.slice(0, n);
}
