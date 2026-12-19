import { stripTrailingEquals } from './linearText';

/**
 * Redaction of known secret values from foreign text (error messages, names, codes, logs).
 *
 * Shared by the token-request boundary (`auth.ts`) and HTTP telemetry (`telemetry.ts`), so a
 * secret is recognised in the same encodings everywhere. Each configured secret is replaced
 * wherever it appears: raw, form-encoded, percent-encoded (either hex case), repeatedly
 * JSON-escaped, base64 and base64url, `\\uXXXX` escapes (surrogate pairs too), percent-encoded
 * UTF-8, `+` for space, partially encoded and mixed forms (and the `user:password` pair of a
 * Basic `Authorization` header). Overlapping matches are merged into one span, and the output
 * is re-validated so a marker can never combine with neighbouring text into a secret.
 *
 * Platform-neutral (`TextEncoder`, `btoa`/`Buffer`, `URLSearchParams`, `JSON`), so the browser
 * build gives the same guarantee as Node. Never throws for any input string.
 *
 * INVARIANTS (security boundary; checked by tests/redact-differential.test.ts against a naive
 * indexOf reference, and by the worst-case work test there):
 *
 * 1. No leak. For every configured secret and every supported whole-string form (raw,
 *    form/percent-encoded in either hex case, JSON-escaped up to MAX_JSON_ESCAPE_DEPTH layers,
 *    base64/base64url padded or not), no occurrence survives in the output, and the output never
 *    ENDS (before the truncation suffix) in a prefix of 4 or more characters of a form that the
 *    cap cut through. Per-character mixed encodings are recognised as well (escape matcher).
 * 2. Never less than the reference. Every character the reference masks (union of all
 *    occurrences of all forms, overlapping and nested ones merged) is masked here too. Extra
 *    masking is allowed only (a) for per-character mixed encodings the reference does not
 *    model, (b) at the cap: text from the earliest occurrence still in progress at the cut (a
 *    prefix of some form that continues to the end of the kept input) is dropped, and (c) the
 *    fail-closed fallbacks (marker collision cleanup, `client_secret` field cuts, internal error
 *    -> REDACTED). Kept text is always a contiguous run of input outside every masked span.
 * 3. Truncation boundary. An input longer than the redactor's cap is cut at the cap (before a
 *    surrogate pair the cap would split), then further cut before the earliest in-progress
 *    occurrence (ring frontier / automaton suffix), or, when that occurrence starts at or inside
 *    a complete occurrence, at the end of the complete occurrence (which is masked, so it keeps
 *    its marker and nothing after it survives); TRUNCATED is appended only if it cannot form a
 *    secret with the kept head.
 * 4. Bounded work. A scan over a string of length n performs at most (n + 1) x costPerChar
 *    matcher state updates (2 x that for the truncation scan, which also walks the written cells
 *    of the frontier), and cap x costPerChar <= REDACT_WORK_BUDGET (cap = min(MAX_REDACT_INPUT,
 *    budget/cost)), for any input, including adversarial near misses and many overlapping
 *    needles. The truncation scan and the first pass scan the (capped) input, n <= cap. The
 *    collision check and cleanup passes scan replacement-EXPANDED output: every input character
 *    becomes at most MAX_MARKER_LENGTH output characters (a 1-character span replaced by the
 *    longest marker), so there n <= MAX_MARKER_LENGTH x cap and one such scan is bounded by
 *    (MAX_MARKER_LENGTH x cap + 1) x costPerChar. Cleanup passes only remove text. A redaction
 *    runs a bounded number of scans (truncation, one pass, <= MAX_CLEANUP_PASSES + 1 collision
 *    checks and <= MAX_CLEANUP_PASSES cleanups, collision checks on short strings).
 */

export const REDACTED = '[REDACTED]';

/**
 * How many layers of JSON string escaping are recognised (`JSON.stringify` applied repeatedly,
 * e.g. a serialized body embedded in a serialized error). Deeper layers are rare; past this
 * depth the field-name patterns below remain as a fallback.
 */
export const MAX_JSON_ESCAPE_DEPTH = 5;

function base64(s: string): string | undefined {
  try {
    if (typeof Buffer !== 'undefined') return Buffer.from(s, 'utf8').toString('base64');
    const bytes = new TextEncoder().encode(s);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  } catch {
    return undefined;
  }
}

/** Standard and URL-safe base64 of `s`, padded and unpadded. Never throws. */
function base64Forms(s: string): string[] {
  const b64 = base64(s);
  if (!b64) return [];
  const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  return [b64, stripTrailingEquals(b64), url, stripTrailingEquals(url)].filter((f) => f.length > 0);
}

const JSON_SHORT: Record<string, string> = {
  '"': '\\"',
  '\\': '\\\\',
  '/': '\\/',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

/**
 * Accepted textual encodings of one code point: literal; JSON short escape (`\"`, `\\`, `\/`
 * ...); `\uXXXX` per UTF-16 unit (so astral characters match as surrogate-pair escapes, in
 * any hex case, mixed with a literal half); percent-encoded UTF-8 bytes (any hex case, so
 * `%c3%bc`); `+` for a space (form encoding). Each character independently picks its form,
 * so partially encoded text matches too. Lowercased forms are compared case-insensitively.
 */
interface CharForms {
  exact: string[];
  ci: string[];
}

function charForms(cp: string): CharForms {
  const exact = new Set<string>([cp]);
  const short = JSON_SHORT[cp];
  if (short) exact.add(short);
  if (cp === ' ') exact.add('+');
  const ci = new Set<string>();
  const units = [...Array(cp.length)].map((_, i) => cp.charCodeAt(i).toString(16).padStart(4, '0'));
  ci.add(units.map((h) => `\\u${h}`).join(''));
  if (cp.length === 2) {
    // One surrogate half literal, the other escaped.
    ci.add(`\\u${units[0]}${cp[1]}`);
    ci.add(`${cp[0]}\\u${units[1]}`);
  }
  try {
    ci.add(
      [...new TextEncoder().encode(cp)].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('')
    );
  } catch {
    /* unencodable: literal and escape forms still apply */
  }
  // Nested JSON escaping: each layer re-serializes the previous layer's forms (canonically, and
  // with `/` also written as `\\/`), so `\\u00fc` and `\\/` match at every supported depth.
  // Bounded by MAX_JSON_ESCAPE_DEPTH and a per-layer doubling, so the set stays small.
  const nest = (layer: Set<string>, into: Set<string>) => {
    let cur = [...layer];
    for (let d = 0; d < MAX_JSON_ESCAPE_DEPTH; d++) {
      const next = new Set<string>();
      for (const f of cur) {
        const j = attempt(() => JSON.stringify(f).slice(1, -1));
        if (j === undefined || j === f) continue;
        next.add(j);
        if (j.includes('/')) next.add(j.split('/').join('\\/'));
      }
      for (const n of next) into.add(n);
      cur = [...next];
      if (!cur.length) break;
    }
  };
  nest(new Set(exact), exact);
  nest(new Set(ci), ci);
  return { exact: [...exact], ci: [...ci] };
}

/** ASCII-only case fold of one UTF-16 unit (the case-insensitive forms are ASCII hex escapes). */
function foldAscii(c: number): number {
  return c >= 65 && c <= 90 ? c + 32 : c;
}

/**
 * Aho-Corasick automaton: every pattern is found in ONE forward pass over the text, in time
 * linear in the text (plus reported matches), however many patterns or near misses there are.
 */
interface AhoCorasick {
  next: Array<Map<number, number>>;
  fail: number[];
  /** Pattern ids ending exactly at this node. */
  own: number[][];
  /** Nearest proper suffix node (via fail links) that ends a pattern, -1 if none. */
  dict: number[];
  /** Longest pattern ending at this node (own or via the fail chain), 0 if none. */
  longest: number[];
  lengths: number[];
  /** Trie depth of each node (length of the pattern prefix it represents). */
  nodeDepth: number[];
}

function buildAhoCorasick(patterns: readonly string[]): AhoCorasick {
  const next: Array<Map<number, number>> = [new Map()];
  const own: number[][] = [[]];
  const longest: number[] = [0];
  const nodeDepth: number[] = [0];
  const lengths = patterns.map((x) => x.length);
  for (let id = 0; id < patterns.length; id++) {
    const pat = patterns[id];
    if (!pat) continue;
    let s = 0;
    for (let k = 0; k < pat.length; k++) {
      const c = pat.charCodeAt(k);
      let t = next[s].get(c);
      if (t === undefined) {
        t = next.length;
        next.push(new Map());
        own.push([]);
        longest.push(0);
        nodeDepth.push(k + 1);
        next[s].set(c, t);
      }
      s = t;
    }
    own[s].push(id);
    if (pat.length > longest[s]) longest[s] = pat.length;
  }
  const fail: number[] = new Array(next.length).fill(0);
  const dict: number[] = new Array(next.length).fill(-1);
  const queue: number[] = [...next[0].values()];
  for (let q = 0; q < queue.length; q++) {
    const s = queue[q];
    const f0 = fail[s];
    if (f0 !== 0) {
      if (longest[f0] > longest[s]) longest[s] = longest[f0];
      dict[s] = own[f0].length ? f0 : dict[f0];
    }
    for (const [c, t] of next[s]) {
      let f = fail[s];
      while (f !== 0 && !next[f].has(c)) f = fail[f];
      const g = next[f].get(c);
      fail[t] = g !== undefined && g !== t ? g : 0;
      queue.push(t);
    }
  }
  return { next, fail, own, dict, longest, lengths, nodeDepth };
}

function acStep(ac: AhoCorasick, s: number, c: number): number {
  let t = ac.next[s].get(c);
  while (t === undefined && s !== 0) {
    s = ac.fail[s];
    t = ac.next[s].get(c);
  }
  return t ?? 0;
}

/** Literal needles: the longest match ending at each position (shorter ones lie inside it). */
function literalSpans(text: string, ac: AhoCorasick): Scan {
  const spans: Array<[number, number]> = [];
  if (ac.next.length === 1) return { spans, partial: text.length };
  let s = 0;
  for (let p = 0; p < text.length; p++) {
    s = acStep(ac, s, text.charCodeAt(p));
    const len = ac.longest[s];
    if (len) spans.push([p + 1 - len, p + 1]);
  }
  // The automaton state is the longest text suffix that is a prefix of some needle.
  return { spans, partial: text.length - openDepth(ac, s) };
}

/**
 * Length of the longest text suffix (ending in automaton state `s`) that a LONGER pattern could
 * still extend: a completed pattern with no continuation is already reported, not in progress.
 */
function openDepth(ac: AhoCorasick, s: number): number {
  while (s !== 0 && ac.next[s].size === 0) s = ac.fail[s];
  return ac.nodeDepth[s];
}

/**
 * Matches found in a text, and `partial`: the earliest start of an occurrence still in
 * progress at the end of the text (text.length if none). Text before `partial` (outside the
 * spans) cannot be the beginning of an occurrence that continues past the end.
 */
interface Scan {
  spans: Array<[number, number]>;
  partial: number;
}

/**
 * Escape-aware matcher: a value occurs with each character written in any of its
 * {@link charForms} (literal, short escape, `\\uXXXX` in any hex case incl. surrogate pairs,
 * percent-UTF-8, `+`, and their nested JSON escapes). All distinct character forms are
 * precomputed into two Aho-Corasick automata (exact, and ASCII-case-folded), and each form maps
 * to the (value, character index) pairs that accept it.
 */
interface EscapeMatcher {
  exact: AhoCorasick;
  ci: AhoCorasick;
  /** owners[k] for exact pattern k / ciOwners for ci: flat [value, charIndex, value, ...]. */
  exactOwners: number[][];
  ciOwners: number[][];
  /** Character count of each value. */
  sizes: number[];
  /** Ring depth: longest form + 1. */
  depth: number;
  /** Upper bound on state updates per text position (for the work budget). */
  costPerChar: number;
  /** The character forms of each value, to check that a trailing near miss can still continue. */
  chars: readonly CharForms[][];
  /** For each flat ring cell offset (see escapeSpans): its value and prefix length. */
  cellValue: Int32Array;
  cellIndex: Int32Array;
}

function buildEscapeMatcher(values: readonly CharForms[][]): EscapeMatcher {
  const exactIdx = new Map<string, number>();
  const ciIdx = new Map<string, number>();
  const exactOwners: number[][] = [];
  const ciOwners: number[][] = [];
  let depth = 1;
  const add = (idx: Map<string, number>, owners: number[][], f: string, v: number, i: number) => {
    let k = idx.get(f);
    if (k === undefined) {
      k = owners.length;
      idx.set(f, k);
      owners.push([]);
    }
    owners[k].push(v, i);
    depth = Math.max(depth, f.length + 1);
  };
  values.forEach((chars, v) => {
    chars.forEach((c, i) => {
      for (const f of new Set(c.exact)) add(exactIdx, exactOwners, f, v, i);
      for (const f of new Set(c.ci)) add(ciIdx, ciOwners, f, v, i);
    });
  });
  const exact = buildAhoCorasick([...exactIdx.keys()]);
  const ci = buildAhoCorasick([...ciIdx.keys()]);
  const sizes = values.map((c) => c.length);
  // Per text position escapeSpans visits every value, recycles one ring row (only the cells
  // written into it, each paid for by a write counted here), and advances the owners of every form ending there. Forms ending at
  // one position are exactly those on one automaton node's dict chain, so the owner work is
  // bounded by the heaviest chain, NOT by the total number of (value, char, form) triples
  // (which grows with secret length and made the budget cap collapse for a PEM key, #853).
  const costPerChar =
    sizes.length + maxChainOwners(exact, exactOwners) + maxChainOwners(ci, ciOwners);
  let width = 0;
  for (const m of sizes) width += m + 1;
  const cellValue = new Int32Array(width);
  const cellIndex = new Int32Array(width);
  let o = 0;
  sizes.forEach((m, v) => {
    for (let i = 0; i <= m; i++, o++) {
      cellValue[o] = v;
      cellIndex[o] = i;
    }
  });
  return {
    exact,
    ci,
    exactOwners,
    ciOwners,
    sizes,
    depth,
    costPerChar,
    chars: values,
    cellValue,
    cellIndex,
  };
}

/**
 * Largest number of (value, character index) owners advanced at one text position: the sum over
 * one node's dict chain (the node itself if it ends a pattern, then its pattern-ending suffixes).
 * Nodes are visited in BFS order, so a dict target is always computed before its referrers.
 */
function maxChainOwners(ac: AhoCorasick, owners: number[][]): number {
  const chain = new Array<number>(ac.next.length).fill(0);
  const order: number[] = [0];
  for (let q = 0; q < order.length; q++) for (const t of ac.next[order[q]].values()) order.push(t);
  let max = 0;
  for (const n of order) {
    if (n === 0) continue;
    let own = 0;
    for (const id of ac.own[n]) own += owners[id].length / 2;
    const d = ac.dict[n];
    chain[n] = own + (d > 0 ? chain[d] : 0);
    if (chain[n] > max) max = chain[n];
  }
  return max;
}

/**
 * Test-only instrumentation of the escape matcher's work (state updates per scan). Internal
 * module (not re-exported by any entry point); used to assert the documented work bound.
 */
let workProbe: { maxScanWork: number } | undefined;

/**
 * @internal Test hook: a redactor for `secrets` with its input cap optionally lowered (to test
 * the truncation boundary on short inputs), plus the work counter of its escape scans.
 */
export function createInstrumentedRedactor(
  secrets: readonly string[],
  inputCap?: number
): {
  redact: (text: string) => string;
  inputCap: number;
  costPerChar: number;
  /** Largest single-scan work (state updates) since creation. */
  maxScanWork: () => number;
} {
  const prep = prepare(secrets, []);
  if (inputCap !== undefined) prep.inputCap = Math.min(prep.inputCap, Math.max(0, inputCap));
  const probe = { maxScanWork: 0 };
  return {
    redact: (text) => {
      workProbe = probe;
      try {
        return redactPrepared(text, prep);
      } catch {
        return REDACTED;
      } finally {
        workProbe = undefined;
      }
    },
    inputCap: prep.inputCap,
    costPerChar: prep.escape.costPerChar,
    maxScanWork: () => probe.maxScanWork,
  };
}

/**
 * ONE forward pass over the text. Per text position at most one state per (value, character
 * index) is kept: the earliest start that matched that prefix ending there, in a ring buffer as
 * deep as the longest form. Each form occurrence (reported by the automata) advances only the
 * states that accept it, so work is O(text length x {@link EscapeMatcher.costPerChar}) in the
 * worst case for any input, near misses included. Nothing is decoded, so malformed escapes are
 * simply non-matches.
 */
function escapeSpans(text: string, em: EscapeMatcher, withPartial: boolean): Scan {
  const spans: Array<[number, number]> = [];
  const nv = em.sizes.length;
  if (!nv) return { spans, partial: text.length };
  // No form is longer than the text, so a shorter ring suffices for short inputs.
  const depth = Math.min(em.depth, text.length + 1);
  // Flat ring: row r, value v, prefix length i at r * width + offsets[v] + i (-1: no state).
  const offsets: number[] = [];
  let width = 0;
  for (const m of em.sizes) {
    offsets.push(width);
    width += m + 1;
  }
  const ring = new Int32Array(depth * width).fill(-1);
  // Ring cells written per row, so recycling a row costs only what was written into it (not
  // the full width, which grows with secret length).
  const touched: number[][] = Array.from({ length: depth }, () => []);
  let se = 0;
  let sc = 0;
  let work = 0;
  const advance = (owners: number[], len: number, end: number) => {
    work += owners.length / 2;
    const from = ((end - len) % depth) * width;
    const to = (end % depth) * width;
    for (let k = 0; k < owners.length; k += 2) {
      const o = offsets[owners[k]] + owners[k + 1];
      const start = ring[from + o];
      if (start === -1) continue;
      const cur = ring[to + o + 1];
      if (cur === -1) touched[end % depth].push(to + o + 1);
      if (cur === -1 || start < cur) ring[to + o + 1] = start;
    }
  };
  for (let p = 0; p <= text.length; p++) {
    const row = (p % depth) * width;
    work += nv;
    for (let v = 0; v < nv; v++) {
      const base = row + offsets[v];
      const done = ring[base + em.sizes[v]];
      if (done !== -1) spans.push([done, p]);
      if (p < text.length && ring[base] === -1) {
        ring[base] = p;
        touched[p % depth].push(base);
      }
    }
    if (p === text.length) break;
    const t = touched[(p + 1) % depth];
    for (const idx of t) ring[idx] = -1;
    t.length = 0;
    const c = text.charCodeAt(p);
    se = acStep(em.exact, se, c);
    for (let n = se; n > 0; n = em.exact.dict[n])
      for (const id of em.exact.own[n]) advance(em.exactOwners[id], em.exact.lengths[id], p + 1);
    sc = acStep(em.ci, sc, foldAscii(c));
    for (let n = sc; n > 0; n = em.ci.dict[n])
      for (const id of em.ci.own[n]) advance(em.ciOwners[id], em.ci.lengths[id], p + 1);
  }
  if (!withPartial) {
    if (workProbe) workProbe.maxScanWork = Math.max(workProbe.maxScanWork, work);
    return { spans, partial: text.length };
  }
  // In progress at the end: a form being written (automaton suffix), or a value prefix of at
  // least one character in any live ring row (a row holds prefixes ending at its position).
  // A row's prefix is still in progress only if the text after it is a prefix of some form
  // (the next one it needs): that text is a suffix of the input that the automata hold open, so
  // it is at most `open` long. Older rows were already broken off by a near miss (#853).
  // Only truncation scans need this. It visits only the cells written into those rows (never
  // the full row width, which grows with secret length); each was paid for by a counted write,
  // so it at most doubles the scan's work and is counted too.
  const open = Math.max(openDepth(em.exact, se), openDepth(em.ci, sc));
  // The open suffix may only prefix an internal character's form (e.g. `%4` for `D` in `aD`),
  // which cannot begin a secret: only a suffix that prefixes a FIRST-character form starts a new
  // occurrence. Ring rows (below) cover occurrences already past their first character (#853).
  let partial = text.length;
  for (let len = open; len > 0 && partial === text.length; len--) {
    work += nv;
    for (let v = 0; v < nv; v++)
      if (canContinue(text, text.length - len, em.chars[v][0])) {
        partial = text.length - len;
        break;
      }
  }
  for (let q = Math.max(0, text.length - depth + 1, text.length - open); q <= text.length; q++) {
    const rowCells = touched[q % depth];
    work += rowCells.length;
    for (const idx of rowCells) {
      const off = idx % width;
      const v = em.cellValue[off];
      const i = em.cellIndex[off];
      if (i < 1 || i >= em.sizes[v]) continue;
      const st = ring[idx];
      if (st !== -1 && st < partial && canContinue(text, q, em.chars[v][i])) partial = st;
    }
  }
  if (workProbe) workProbe.maxScanWork = Math.max(workProbe.maxScanWork, work);
  return { spans, partial };
}

/**
 * Whether the text after `q` (to the end) is a prefix of some form of the next required
 * character, i.e. the prefix ending at `q` is still in progress rather than broken off by a near
 * miss that cannot encode that character (e.g. `%6` when `X` = `%58` is needed, #853).
 */
function canContinue(text: string, q: number, next: CharForms): boolean {
  const rest = text.slice(q);
  if (!rest) return true;
  if (next.exact.some((f) => f.startsWith(rest))) return true;
  let folded = '';
  for (let k = 0; k < rest.length; k++)
    folded += String.fromCharCode(foldAscii(rest.charCodeAt(k)));
  return next.ci.some((f) => f.startsWith(folded));
}

/** `f` with every percent escape in lower and in upper hex (mixed case is caught per character). */
function percentCaseForms(f: string): string[] {
  const lower = f.replace(/%[0-9A-Fa-f]{2}/g, (x) => x.toLowerCase());
  const upper = f.replace(/%[0-9A-Fa-f]{2}/g, (x) => x.toUpperCase());
  return [f, lower, upper];
}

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
    attempt(() => new URLSearchParams(new URLSearchParams({ x: s }).toString()).get('x') ?? ''),
    // ...and that normalized value re-encoded, as a wrapper that URI-encodes the parsed field.
    attempt(() =>
      encodeURIComponent(
        s.replace(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
          '\uFFFD'
        )
      )
    ),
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
  for (const f of base64Forms(s)) forms.add(f);
  // Longest first, so a longer form is not partially consumed by a shorter one it contains.
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Inputs longer than this many characters are truncated before matching, so redaction cost
 * stays bounded for any input (error messages are capped far below this anyway).
 */
export const MAX_REDACT_INPUT = 64 * 1024;

/**
 * Upper bound on matcher state updates for one pass over the input. A redactor's effective input
 * cap is lowered so input length x per-character variant cost stays within it, keeping the
 * worst-case synchronous time small (auth retries, browser main thread) for any secret set.
 */
export const REDACT_WORK_BUDGET = 16 * 1024 * 1024;

/** The input cap is never lowered below this many characters (error messages fit easily). */
export const MIN_REDACT_INPUT = 4 * 1024;

/** Marker appended when the input was truncated to {@link MAX_REDACT_INPUT}. */
export const TRUNCATED = '…[truncated]';

/**
 * Prepare a redactor for one fixed set of secrets. The secret values are copied and every
 * variant is precomputed HERE, once: later changes to the caller's sources (a token cache
 * refresh, a rotated secret) cannot change what a call to the returned function redacts, so
 * all strings sanitized through one redactor are redacted against the same snapshot.
 *
 * The returned function replaces every recognised form of each secret in `text` (and the
 * Basic-auth form of each `[user, password]` pair), then cuts any surviving `client_secret`
 * form field or (possibly multiply escaped) JSON member. Every occurrence of every form is
 * located in the ORIGINAL text (overlapping matches included) by plain substring search and a
 * linear escape-aware scan, the covered spans are merged, and each merged span is replaced
 * once, so inserted markers are never rescanned. The marker contains no configured form.
 * Neither this factory nor the returned function ever throws; on internal failure the
 * returned function yields {@link REDACTED} (fail closed).
 */
export function createRedactor(
  secrets: readonly (string | undefined)[],
  pairs: readonly (readonly [string | undefined, string | undefined])[] = []
): (text: string) => string {
  let prepared: Prepared | undefined;
  try {
    prepared = prepare(secrets, pairs);
  } catch {
    prepared = undefined;
  }
  const fn = (text: string): string => {
    const input = typeof text === 'string' ? text : '';
    if (!prepared) return REDACTED;
    try {
      return redactPrepared(input, prepared);
    } catch {
      // Fail closed: never return unredacted text.
      return REDACTED;
    }
  };
  // Effective input cap (inputs longer than this are truncated), so callers can tell a
  // secret match from truncation. 0 when preparation failed (every output is REDACTED).
  return Object.assign(fn, { inputCap: prepared ? prepared.inputCap : 0 });
}

/** One-shot form of {@link createRedactor}. Never throws. */
export function redactSecrets(
  text: string,
  secrets: readonly (string | undefined)[],
  pairs: readonly (readonly [string | undefined, string | undefined])[] = []
): string {
  return createRedactor(secrets, pairs)(text);
}

interface Prepared {
  literals: AhoCorasick;
  escape: EscapeMatcher;
  /** Input length cap for this secret set: {@link MAX_REDACT_INPUT}, lowered to fit the budget. */
  inputCap: number;
  /** Upper bound on the text length one secret occurrence can span. */
  maxSpan: number;
}

function prepare(
  secrets: readonly (string | undefined)[],
  pairs: readonly (readonly [string | undefined, string | undefined])[]
): Prepared {
  const values = new Set<string>();
  for (const s of [...secrets]) if (typeof s === 'string' && s) values.add(s);
  for (const [u, p] of [...pairs]) if (u && p) values.add(`${u}:${p}`);
  const needles = new Set<string>();
  for (const v of values)
    for (const f of secretForms(v)) for (const c of percentCaseForms(f)) needles.add(c);
  // Escape-aware matching covers the base64 forms too (JSON may write `/` as `\/` or `\u002f`).
  const escValues = new Set<string>(values);
  for (const v of values) for (const b of base64Forms(v)) escValues.add(b);
  const escChars = [...escValues].map((v) => Array.from(v).map(charForms));
  let maxSpan = 0;
  for (const n of needles) maxSpan = Math.max(maxSpan, n.length);
  for (const cs of escChars) {
    let len = 0;
    for (const c of cs)
      len += Math.max(...c.exact.map((x) => x.length), ...c.ci.map((x) => x.length));
    maxSpan = Math.max(maxSpan, len);
  }
  const escapeMatcher = buildEscapeMatcher(escChars);
  // Bound TOTAL work (input x variants), not just input length: many or long secrets with many
  // escape variants lower the cap so one pass never exceeds REDACT_WORK_BUDGET state updates.
  const byBudget = escapeMatcher.costPerChar
    ? Math.floor(REDACT_WORK_BUDGET / escapeMatcher.costPerChar)
    : MAX_REDACT_INPUT;
  // The budget is a hard upper bound: a long, repetitive secret set lowers the cap below the
  // usual floors rather than overrunning it (an input beyond the cap is truncated, fail closed).
  const inputCap = Math.max(0, Math.min(MAX_REDACT_INPUT, byBudget));
  return { literals: buildAhoCorasick([...needles]), escape: escapeMatcher, maxSpan, inputCap };
}

function findSpans(text: string, p: Prepared): Array<[number, number]> {
  return scan(text, p, false).spans;
}

/** `withPartial`: also compute the in-progress frontier (only truncation scans use it). */
function scan(text: string, p: Prepared, withPartial: boolean): Scan {
  const a = literalSpans(text, p.literals);
  const b = escapeSpans(text, p.escape, withPartial);
  return { spans: [...a.spans, ...b.spans], partial: Math.min(a.partial, b.partial) };
}

const MARKERS = [REDACTED, '[***]', '[secret removed]', '#'];
/** Longest marker: the per-character expansion bound of a pass (see INVARIANTS 4). */
export const MAX_MARKER_LENGTH = 16;

/** Bound on the marker-collision cleanup passes (each pass is linear). */
const MAX_CLEANUP_PASSES = 2;

function redactPrepared(text: string, prep: Prepared): string {
  let truncated = false;
  if (text.length > prep.inputCap) {
    truncated = true;
    // Never split a surrogate pair at the cap: a lone high surrogate is not a character of
    // the input, so the cut falls before the whole code point (#937).
    let cap = prep.inputCap;
    // A code point above U+FFFF starting at cap - 1 is exactly a high surrogate there followed
    // by a low surrogate at cap.
    if (cap > 0 && (text.codePointAt(cap - 1) ?? 0) > 0xffff) cap--;
    text = text.slice(0, cap);
    // Cut before the earliest occurrence still in progress at the cap, so the kept text holds no
    // fragment of a secret. Cutting the input (not trimming the output) keeps the boundary exact
    // even when replacements change lengths. An in-progress occurrence that starts at or inside a
    // complete occurrence (which ends within the cap) is cut at that occurrence's end instead of
    // its start: everything up to that end is masked anyway, so the complete occurrence keeps its
    // marker and no text before it is lost (#937). Spans that start before the cut and end after
    // it chain (overlapping occurrences), so this runs to a fixed point; the cut only grows, and
    // never past the cap (every span lies within the scanned text).
    const sc = scan(text, prep, true);
    let cut = sc.partial;
    const spans = sc.spans.sort((a, b) => a[0] - b[0]);
    for (let moved = true; moved; ) {
      moved = false;
      for (const [s, e] of spans)
        if (s <= cut && e > cut) {
          cut = e;
          moved = true;
        }
    }
    text = text.slice(0, cut);
  }
  const collides = (m: string) => findSpans(m, prep).length > 0;
  // A marker that contains a configured form would itself leak it; fall back to removal.
  const marker = MARKERS.find((m) => !collides(m)) ?? '';
  const pass = (text: string, marker: string): string => {
    // Field values are located on the text BEFORE configured values are replaced: a configured
    // value overlapping a field name (e.g. `client_`) would otherwise erase the name and hide
    // the value from the field fallbacks below.
    const spans = findSpans(text, prep).concat(secretFieldSpans(text));
    let out = text;
    if (spans.length) {
      spans.sort((a, b) => a[0] - b[0]);
      let result = '';
      let pos = 0;
      let [s0, e0] = spans[0];
      const flush = () => {
        result += text.slice(pos, s0) + marker;
        pos = e0;
      };
      for (const [s, e] of spans.slice(1)) {
        if (s <= e0) e0 = Math.max(e0, e);
        else {
          flush();
          [s0, e0] = [s, e];
        }
      }
      flush();
      out = result + text.slice(pos);
    }
    // Any client_secret field that survived (e.g. an unforeseen encoding) is cut too.
    out = out
      .replace(/(client_secret=)[^&\s]*/gi, (_, k: string) => k + marker)
      // A value cut off at the end (truncation removed its closing quote, possibly mid-escape)
      // is redacted too: everything after the opening quote is secret.
      .replace(
        /("client_?secret"\s*:\s*")(?:[^"\\]|\\.)*("|\\?$)/gi,
        (_, k: string, q: string) => `${k}${marker}${q === '"' ? '"' : ''}`
      );
    return cutEscapedSecretMembers(out, marker);
  };
  let out = pass(text, marker);
  // A marker plus neighbouring text can recreate a secret: validate the final output and
  // strip remaining forms. Removal can cascade (each pass exposing a new occurrence), so the
  // passes are bounded: if a collision survives them, the field is discarded (fail closed).
  for (let i = 0; collides(out); i++) {
    if (i >= MAX_CLEANUP_PASSES) return '';
    const next = pass(out, '');
    if (next === out) return '';
    out = next;
  }
  if (truncated) {
    // The input was cut before any fragment of a secret (above), so the output needs no
    // trimming; without a partial occurrence nothing is dropped, so a large secret does not
    // blank ordinary truncated text (#853).
    const head = out;
    // The suffix itself (or the suffix joined to the head) could form a secret: try the
    // standard suffix, then the collision-free marker, then nothing.
    // `head` is a prefix of collision-free output and so contains no form; a form in
    // `head + sfx` must therefore end inside the suffix and start at most maxSpan characters
    // before it, so only that window needs checking (keeps this O(suffix), not O(input)).
    const tail = head.slice(Math.max(0, head.length - prep.maxSpan));
    const sfx = [TRUNCATED, marker, ''].find((c) => !collides(tail + c));
    out = sfx === undefined ? '' : head + sfx;
  }
  return out;
}

/**
 * Value spans of `client_secret` fields in `text` (query/form values, JSON string values
 * including one cut off at the end, and everything after an escaped key). Linear regexes.
 */
function secretFieldSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const m of text.matchAll(/client_secret=([^&\s]*)/gi)) {
    const s = (m.index ?? 0) + m[0].length - m[1].length;
    if (m[1].length) spans.push([s, s + m[1].length]);
  }
  for (const m of text.matchAll(/"client_?secret"\s*:\s*"((?:[^"\\]|\\.)*\\?)(?="|$)/gi)) {
    const s = (m.index ?? 0) + m[0].length - m[1].length;
    if (m[1].length) spans.push([s, s + m[1].length]);
  }
  for (const m of text.matchAll(/\\"client_?secret/gi)) {
    const s = (m.index ?? 0) + m[0].length;
    if (s < text.length) spans.push([s, text.length]);
  }
  return spans;
}

/**
 * Escaped (`\"client_secret\"`) members: the closing delimiter of an escaped value cannot be
 * found reliably (an embedded quote at a deeper escape depth looks like it), so everything after
 * the key is discarded. Linear scan, no backtracking.
 */
function cutEscapedSecretMembers(v: string, marker: string): string {
  const key = /"client_?secret/gi;
  let m: RegExpExecArray | null = key.exec(v);
  while (m) {
    if (m.index > 0 && v[m.index - 1] === '\\') {
      return `${v.slice(0, m.index + m[0].length)}${marker}`;
    }
    m = key.exec(v);
  }
  return v;
}

const NATIVE_ERROR_PROTOS: ReadonlySet<object> = new Set(
  [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, AggregateError].map(
    (c) => c.prototype
  )
);
function isNativeErrorProto(p: object): boolean {
  return NATIVE_ERROR_PROTOS.has(p);
}

/** Maximum nesting depth {@link redactDeep} descends before replacing a value with a marker. */
export const MAX_REDACT_DEPTH = 8;

/** True when a key on a non-native prototype of `v` (a subclass field/getter/method name) would be altered by `redact`, i.e. names a credential. */
function inheritedKeyLeaks(v: object, redact: (text: string) => string): boolean {
  for (
    let proto = Object.getPrototypeOf(v);
    proto && proto !== Error.prototype && proto !== Object.prototype && !isNativeErrorProto(proto);
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const k of Reflect.ownKeys(proto)) {
      const text = typeof k === 'symbol' ? k.description : k;
      if (text !== undefined && redact(text) !== text) return true;
    }
    // `util.inspect` prints the constructor's name (and any `Symbol.toStringTag`) as the prefix.
    for (const key of ['constructor', Symbol.toStringTag] as const) {
      try {
        const d = Object.getOwnPropertyDescriptor(proto, key);
        if (!d) continue;
        if (!('value' in d)) return true; // an accessor could compute anything: fail closed
        const val = key === 'constructor' && typeof d.value === 'function' ? d.value.name : d.value;
        if (typeof val === 'string' && redact(val) !== val) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

/**
 * Deep-sanitize an arbitrary value (a log argument, a support-log message, an error) for
 * output: every string reachable from it — including an Error's `message`, `stack`, nested
 * `cause` chain, `AggregateError.errors` and any own enumerable property — is passed through
 * `redact`. Errors are rebuilt with their original prototype (so `instanceof`, `name`,
 * `util.inspect` and `JSON.stringify` keep working) but carry only redacted text; their
 * original `toJSON`/`inspect` are never invoked. Cycles are preserved, depth is bounded by
 * {@link MAX_REDACT_DEPTH}. Never throws; on internal failure returns {@link REDACTED}.
 */
export function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  const seen = new WeakMap<object, unknown>();
  // Placeholder from the redactor itself: when a configured secret equals REDACTED, the
  // redactor's collision-safe marker is used instead, so a placeholder never reveals a secret.
  let marker: string;
  try {
    marker = redact(REDACTED);
  } catch {
    marker = '';
  }
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return redact(v);
    if (typeof v === 'bigint' || typeof v === 'number') {
      const s = String(v);
      return redact(s) === s ? v : marker;
    }
    // A symbol's description can carry a credential; a callable can reach state (or a custom
    // inspect hook) the sanitized copy does not carry, so it is withheld whole.
    if (typeof v === 'symbol') {
      const d = v.description;
      return d === undefined || redact(d) === d ? v : Symbol(redact(d));
    }
    if (typeof v === 'function') return '[Function]';
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return seen.get(v);
    if (depth >= MAX_REDACT_DEPTH) return '[Truncated]';
    // Fresh instances: drop own (possibly credential-bearing) properties and hooks; a regexp
    // whose source embeds a credential is withheld entirely.
    if (v instanceof Date) return new Date(v.getTime());
    if (v instanceof RegExp) {
      const s = `/${v.source}/${v.flags}`;
      return redact(s) === s ? new RegExp(v.source, v.flags) : marker;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      seen.set(v, out);
      for (const x of v) out.push(walk(x, depth + 1));
      return out;
    }
    if (v instanceof Map) {
      const out = new Map();
      seen.set(v, out);
      for (const [k, x] of v) out.set(walk(k, depth + 1), walk(x, depth + 1));
      return out;
    }
    if (v instanceof Set) {
      const out = new Set();
      seen.set(v, out);
      for (const x of v) out.add(walk(x, depth + 1));
      return out;
    }
    const isErr = v instanceof Error;
    // An inherited key (string or symbol description) that carries a credential stays reachable
    // on the retained prototype (e.g. via `inspect(err, { showHidden: true })`), so renaming it
    // on the copy is not enough: withhold the whole error.
    if (isErr && inheritedKeyLeaks(v, redact)) {
      seen.set(v, marker);
      return marker;
    }
    // Errors keep their prototype; any other class instance becomes a plain object (its
    // methods could reach private state the copy does not carry, e.g. a custom inspect).
    const out: Record<string, unknown> = Object.create(
      isErr ? Object.getPrototypeOf(v) : Object.prototype
    );
    seen.set(v, out);
    const src = v as Record<string, unknown>;
    if (isErr) {
      const def = (k: string, enumerable: boolean) => {
        let raw: unknown;
        try {
          raw = src[k];
        } catch {
          return;
        }
        if (raw === undefined && !(k in src)) return;
        Object.defineProperty(out, k, {
          value: walk(raw, depth + 1),
          enumerable,
          writable: true,
          configurable: true,
        });
      };
      def(
        'name',
        Object.hasOwn(src, 'name') && Object.prototype.propertyIsEnumerable.call(src, 'name')
      );
      def('message', false);
      def('stack', false);
      if (Object.hasOwn(src, 'cause')) def('cause', false);
      if (Object.hasOwn(src, 'errors')) def('errors', false);
      // Shadow inherited serialization hooks: a subclass's toJSON / custom inspect could
      // return raw state the sanitized copy does not carry.
      for (const hook of ['toJSON', Symbol.for('nodejs.util.inspect.custom')]) {
        Object.defineProperty(out, hook, {
          value: undefined,
          enumerable: false,
          writable: true,
          configurable: true,
        });
      }
      // Shadow inherited coercion hooks too (`String(err)`, `'%s'` formatting): coercion of the
      // copy uses only its redacted name and message.
      const coerce = function (this: Record<string, unknown>): string {
        const name = typeof this.name === 'string' ? this.name : 'Error';
        const msg = typeof this.message === 'string' ? this.message : '';
        return msg ? `${name}: ${msg}` : name;
      };
      for (const hook of ['toString', Symbol.toPrimitive]) {
        Object.defineProperty(out, hook, {
          value: coerce,
          enumerable: false,
          writable: true,
          configurable: true,
        });
      }
      // Shadow every other non-method property a user-defined prototype contributes (data and
      // accessors, string and symbol keys): the copy keeps the prototype for `instanceof`, but
      // inherited state (`prototype.config = { password }`) must not reach output unredacted.
      for (
        let proto = Object.getPrototypeOf(v);
        proto &&
        proto !== Error.prototype &&
        proto !== Object.prototype &&
        !isNativeErrorProto(proto);
        proto = Object.getPrototypeOf(proto)
      ) {
        for (const k of Reflect.ownKeys(proto)) {
          if (k === 'constructor' || Object.hasOwn(out, k)) continue;
          const d = Object.getOwnPropertyDescriptor(proto, k);
          if (!d || typeof d.value === 'function') continue;
          let raw: unknown;
          try {
            raw = d.get ? d.get.call(src) : d.value;
          } catch {
            raw = undefined;
          }
          Object.defineProperty(out, k, {
            value: walk(raw, depth + 1),
            enumerable: false,
            writable: true,
            configurable: true,
          });
        }
      }
    }
    for (const k of Object.keys(src)) {
      if (isErr && (k === 'message' || k === 'stack' || k === 'cause' || k === 'errors')) continue;
      let raw: unknown;
      try {
        raw = src[k];
      } catch {
        continue;
      }
      // Own toJSON/inspect hooks could re-expose the raw value: drop them.
      if (typeof raw === 'function') continue;
      out[redact(k)] = walk(raw, depth + 1);
    }
    return out;
  };
  try {
    return walk(value, 0);
  } catch {
    return REDACTED;
  }
}
