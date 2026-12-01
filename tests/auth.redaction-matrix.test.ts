import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build, type Plugin } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { REDACTED, redactSecrets } from '../src/runtime/secretRedaction';
import { ENCODINGS, PATHS, runRedactionMatrix } from './fixtures/redaction-matrix';

/**
 * Value-based credential redaction (#762) with browser parity (#778).
 *
 * The same matrix — every configured secret × every encoding (raw, form/percent-encoded,
 * JSON-escaped, base64, base64url, Basic Authorization) × every error path (message, name,
 * code, cause chain, headers/body properties, AggregateError inner errors and their causes)
 * — runs in Node and in the browser build, and asserts the secret reaches neither the thrown
 * error (deeply), telemetry, nor logs.
 */

describe('redactSecrets', () => {
  it('redacts overlapping secrets whole, longest first', () => {
    const r = (t: string) => redactSecrets(t, ['abc', 'abcdef']);
    expect(r('x abcdef y abc')).toBe(`x ${REDACTED} y ${REDACTED}`);
  });
  it('redacts every encoding of every secret', () => {
    const secret = 'p@ss w/ord+="\\';
    const r = (t: string) => redactSecrets(t, [secret], [['user', secret]]);
    for (const [name, enc] of Object.entries(ENCODINGS)) {
      const out = r(`v=${enc(secret)}`);
      if (name === 'basic-authorization') continue; // uses the fixture's client id
      expect(out, name).not.toContain(enc(secret));
    }
    const basic = Buffer.from(`user:${secret}`).toString('base64');
    expect(r(`Authorization: Basic ${basic}`)).not.toContain(basic);
  });
  it('ignores empty secrets', () => {
    expect(redactSecrets('unchanged', ['', undefined])).toBe('unchanged');
  });
});

describe('token-request redaction matrix (Node)', () => {
  it('leaks no secret in any encoding on any path', async () => {
    const res = await runRedactionMatrix();
    expect(res.cases).toBeGreaterThanOrEqual(
      3 * Object.keys(ENCODINGS).length * Object.keys(PATHS).length
    );
    expect(res.leaks).toEqual([]);
    expect(res.aggregateKept).toBe(true);
  });

  it('keeps AggregateError structure: inner messages and causes, sanitized', async () => {
    const { createAuthFacade } = await import('../src/runtime/auth');
    const { hydrateConfig } = await import('../src/runtime/unifiedConfiguration');
    const { createTestClock } = await import('../src/runtime/clock');
    const config = hydrateConfig({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'id',
        CAMUNDA_CLIENT_SECRET: 'topsecret-762',
        CAMUNDA_OAUTH_RETRY_MAX: '1',
      },
    }).config;
    const auth = createAuthFacade(config, {
      clock: createTestClock({ start: 0 }),
      fetch: async () => {
        throw new AggregateError(
          [
            Object.assign(
              new Error('ECONNREFUSED ::1 topsecret-762', { cause: new Error('why') }),
              {
                code: 'ECONNREFUSED',
                request: { body: 'client_secret=topsecret-762' },
              }
            ),
          ],
          'all failed'
        );
      },
    });
    const err: any = await auth.getAuthHeaders().catch((e) => e);
    const agg = err.cause;
    expect(agg.message).toBe('all failed');
    expect(agg.errors).toHaveLength(1);
    expect(agg.errors[0].message).toBe(`ECONNREFUSED ::1 ${REDACTED}`);
    expect(agg.errors[0].code).toBe('ECONNREFUSED');
    expect(agg.errors[0].request).toBeUndefined();
    expect(agg.errors[0].cause.message).toBe('why');
  });
});

const root = resolve(__dirname, '..');
const pkg = require(join(root, 'package.json'));
const packageImports: Plugin = {
  name: 'package-imports-browser',
  setup(b) {
    b.onResolve({ filter: /^#/ }, (args) => {
      let target = pkg.imports?.[args.path];
      while (target && typeof target === 'object')
        target = target.browser ?? target.import ?? target.default;
      if (typeof target !== 'string') return { errors: [{ text: `no mapping for ${args.path}` }] };
      return {
        path: join(root, target.replace(/^\.\/dist\//, 'src/').replace(/\.c?js$/, '.ts')),
      };
    });
  },
};

const SANDBOX = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  // Simulate a browser: no Node fingerprint and no Buffer.
  Object.defineProperty(process, 'versions', { value: {}, writable: true, configurable: true });
  delete globalThis.Buffer;
  const m = await import(workerData.url);
  parentPort.postMessage({ noBuffer: typeof Buffer === 'undefined', res: await m.runRedactionMatrix() });
})().catch((e) => parentPort.postMessage({ crashed: String((e && e.stack) || e) }));
`;

describe('token-request redaction matrix (browser build)', () => {
  it('gives the same guarantee as Node', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'camunda-redaction-browser-'));
    try {
      const out = await build({
        entryPoints: [join(__dirname, 'fixtures/redaction-matrix.ts')],
        bundle: true,
        write: false,
        platform: 'browser',
        format: 'esm',
        conditions: ['browser'],
        logLevel: 'silent',
        plugins: [packageImports],
      });
      const bundle = join(dir, 'matrix.mjs');
      writeFileSync(bundle, out.outputFiles[0].text);
      const sandbox = join(dir, 'sandbox.cjs');
      writeFileSync(sandbox, SANDBOX);
      const report: any = await new Promise((ok, fail) => {
        const w = new Worker(sandbox, { workerData: { url: pathToFileURL(bundle).href } });
        w.once('message', ok);
        w.once('error', fail);
      });
      if (report.crashed) throw new Error(report.crashed);
      expect(report.noBuffer).toBe(true);
      expect(report.res.leaks).toEqual([]);
      expect(report.res.aggregateKept).toBe(true);
      expect(report.res.cases).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

import { describe as _d, expect as _e, it as _i } from 'vitest';
import { createAuthFacade as _caf } from '../src/runtime/auth';
import { createTestClock as _ctc } from '../src/runtime/clock';
import { hydrateConfig as _hc } from '../src/runtime/unifiedConfiguration';

_d('hostile AggregateError.errors array', () => {
  _i('does not escape redaction via overridden slice/iterator', async () => {
    const secret = 'hostile-secret-762-xyz';
    const config = _hc({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'c',
        CAMUNDA_CLIENT_SECRET: secret,
        CAMUNDA_OAUTH_RETRY_MAX: '1',
        CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
        CAMUNDA_OAUTH_CACHE_DIR: '',
      },
    }).config;
    const boom = () => {
      throw new Error(`leak ${secret}`);
    };
    const errs: any = [new Error('a')];
    errs.slice = () => ({ [Symbol.iterator]: boom });
    errs[Symbol.iterator] = boom;
    const agg = new AggregateError([], 'agg');
    Object.defineProperty(agg, 'errors', { value: errs });
    const auth = _caf(config, {
      fetch: async () => {
        throw agg;
      },
      clock: _ctc({ start: 1_700_000_000_000 }),
    });
    const err: any = await auth.getAuthHeaders().then(
      () => undefined,
      (e) => e
    );
    _e(err).toBeDefined();
    _e(err.constructor.name).toBe('CamundaAuthError');
    _e(String(err.message) + String(err.cause?.message)).not.toContain(secret);
  });
});
