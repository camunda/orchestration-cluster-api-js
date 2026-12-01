/**
 * Platform-neutral redaction matrix (#762, #778). Runs in Node directly and, bundled with the
 * `browser` condition, in a simulated browser runtime (no Buffer, no process.versions.node).
 * Returns a list of leaks; an empty list means every secret was redacted in every encoding on
 * every path. Uses no Node APIs and no test framework.
 */
import { createAuthFacade } from '../../src/runtime/auth';
import { createTestClock } from '../../src/runtime/clock';
import { secretForms } from '../../src/runtime/secretRedaction';
import { hydrateConfig } from '../../src/runtime/unifiedConfiguration';

const CLIENT_ID = 'client-762';
// Overlapping secrets are covered by the second set: the shorter is a prefix of the longer.
export const SECRET_SETS = ['S3cr3t+/=&"q\\b-762 ü€😀', 'abc', 'abcd'];

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Each encoding a secret is injected in. */
export const ENCODINGS: Record<string, (s: string) => string> = {
  raw: (s) => s,
  'form-encoded': (s) => new URLSearchParams({ x: s }).toString().slice(2),
  'percent-encoded': (s) => encodeURIComponent(s),
  'percent-encoded (lowercase escapes)': (s) =>
    encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  'percent-encoded (mixed-case escapes)': (s) =>
    encodeURIComponent(s).replace(/%([0-9A-F])([0-9A-F])/g, (_, a, b) => `%${a}${b.toLowerCase()}`),
  'percent-encoded utf-8 (lowercase hex)': (s) =>
    encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  'form-encoded (+ for space, lowercase hex)': (s) =>
    new URLSearchParams({ x: s })
      .toString()
      .slice(2)
      .replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
  'percent-encoded every byte': (s) =>
    [...new TextEncoder().encode(s)]
      .map((b) => `%${b.toString(16).padStart(2, '0').toUpperCase()}`)
      .join(''),
  'partially percent-encoded': (s) =>
    [...s].map((c, i) => (i % 2 ? encodeURIComponent(c) : c)).join(''),
  'percent-encoded after malformed sequences': (s) => `%E2%ZZ%${encodeURIComponent(s)}%E2%8`,
  'json-escaped': (s) => JSON.stringify(s).slice(1, -1),
  'json-escaped with \\/': (s) => JSON.stringify(s).slice(1, -1).replace(/\//g, '\\/'),
  'json \\uXXXX (lowercase, surrogate pairs)': (s) =>
    [...Array(s.length)]
      .map((_, i) => `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`)
      .join(''),
  'json \\uXXXX (uppercase, mixed with short escapes)': (s) =>
    [...Array(s.length)]
      .map((_, i) =>
        i % 2
          ? JSON.stringify(s[i]).slice(1, -1).replace(/\//g, '\\/')
          : `\\u${s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase()}`
      )
      .join(''),
  base64: (s) => b64(s),
  base64url: (s) => b64(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  'basic-authorization': (s) => `Basic ${b64(`${CLIENT_ID}:${s}`)}`,
};

/** Each error field / path the injected value is placed on. */
export const PATHS: Record<string, (v: string) => unknown> = {
  message: (v) => new Error(`failed ${v}`),
  name: (v) => Object.assign(new Error('x'), { name: v }),
  code: (v) => Object.assign(new Error('x'), { code: v }),
  'cause message': (v) => new Error('outer', { cause: new Error(`inner ${v}`) }),
  'headers and body properties': (v) =>
    Object.assign(new Error('x'), { headers: { Authorization: v }, body: v }),
  'AggregateError inner message': (v) =>
    new AggregateError([new Error(`a ${v}`), new Error('b')], `agg ${v}`),
  'AggregateError inner cause': (v) =>
    new AggregateError([new Error('a', { cause: new Error(`deep ${v}`) })], 'agg'),
  'nested AggregateError': (v) =>
    new AggregateError([new AggregateError([new Error(`n ${v}`)], 'mid')], 'top'),
  string: (v) => `thrown ${v}`,
};

/** Every string reachable from `value` (own props incl. non-enumerable, bounded). */
function strings(value: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object' || seen.has(value) || seen.size > 1000) return out;
  seen.add(value);
  for (const k of Object.getOwnPropertyNames(value)) {
    out.push(k);
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (d && 'value' in d) strings(d.value, out, seen);
  }
  return out;
}

export interface MatrixResult {
  cases: number;
  leaks: string[];
  aggregateKept: boolean;
}

export async function runRedactionMatrix(): Promise<MatrixResult> {
  const leaks: string[] = [];
  let cases = 0;
  let aggregateKept = false;
  for (const secret of SECRET_SETS) {
    const config = hydrateConfig({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: CLIENT_ID,
        CAMUNDA_CLIENT_SECRET: secret,
        CAMUNDA_OAUTH_RETRY_MAX: '2',
        CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
        CAMUNDA_OAUTH_CACHE_DIR: '',
      },
    }).config;
    // Forms the output must not contain. Short secrets ('abc') are checked raw only: their
    // base64 forms are too short to be meaningful and collide with ordinary text.
    const forbidden = secret.length >= 8 ? secretForms(secret) : [secret];
    forbidden.push(...secretForms(`${CLIENT_ID}:${secret}`).filter((f) => f.length >= 8));
    // Independently generated encodings too, so a production secretForms() defect (e.g. a
    // missing browser base64 branch) cannot hide a leak from the assertions.
    if (secret.length >= 8) {
      for (const enc of Object.values(ENCODINGS))
        forbidden.push(enc(secret).replace(/^Basic /, ''));
    }
    for (const [encName, enc] of Object.entries(ENCODINGS)) {
      for (const [pathName, make] of Object.entries(PATHS)) {
        cases++;
        const captured: unknown[] = [];
        const rec = (...a: unknown[]) => {
          captured.push(a);
        };
        const logger: any = {
          level: () => 'silly',
          setLevel: () => {},
          setTransport: () => {},
          error: rec,
          warn: rec,
          info: rec,
          debug: rec,
          trace: rec,
          silly: rec,
          code: rec,
        };
        logger.scope = () => logger;
        const auth = createAuthFacade(config, {
          fetch: async () => {
            throw make(enc(secret));
          },
          logger,
          clock: createTestClock({ start: 1_700_000_000_000 }),
          telemetryHooks: { authStart: rec, authError: rec, retry: rec },
        });
        const err = await auth.getAuthHeaders().then(
          () => undefined,
          (e) => e
        );
        captured.push(err);
        if (pathName === 'nested AggregateError' && (err as any)?.cause?.errors?.[0]?.errors) {
          aggregateKept = true;
        }
        const all = strings(captured).join('\n');
        for (const f of forbidden) {
          if (all.includes(f))
            leaks.push(`${JSON.stringify(secret)} ${encName} via ${pathName}: ${f}`);
        }
      }
    }
  }
  return { cases, leaks, aggregateKept };
}
