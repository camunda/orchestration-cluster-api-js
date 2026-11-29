import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthFacade } from '../src/runtime/auth';
import { createTestClock } from '../src/runtime/clock';
import type { Logger } from '../src/runtime/logger';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Canary tests for the OAuth token disk cache hardening (#732).
 *
 * The disk cache must keep bearer tokens away from other local users: it must
 * never write through a planted symlink, never trust a planted token, refuse a
 * directory another user controls, and create its directory owner-only.
 * Mirrors camunda/camunda-8-js-sdk#926. POSIX-only (mode bits, uids, symlinks).
 */

const START = 1_700_000_000_000;
const posix = process.platform !== 'win32';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'camunda-oauth-harden-'));
  dirs.push(d);
  return d;
}

function oauthConfig(cacheDir: string, extra: Record<string, string> = {}) {
  return hydrateConfig({
    env: {
      CAMUNDA_AUTH_STRATEGY: 'OAUTH',
      CAMUNDA_CLIENT_ID: 'id',
      CAMUNDA_CLIENT_SECRET: 'shhh',
      CAMUNDA_OAUTH_RETRY_MAX: '1',
      CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
      CAMUNDA_OAUTH_CACHE_DIR: cacheDir,
      ...extra,
    },
  }).config;
}

function tokenFetch(token = 'fresh-token') {
  return vi.fn(async () => {
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: token, expires_in: 3600 }),
    } as any;
  });
}

function recordingLogger() {
  const warnings: string[] = [];
  const logger: Logger = {
    level: () => 'debug',
    setLevel: () => {},
    setTransport: () => {},
    error: () => {},
    warn: (...args: any[]) => {
      warnings.push(args.map(String).join(' '));
    },
    info: () => {},
    debug: () => {},
    trace: () => {},
    silly: () => {},
    code: () => {},
    scope: () => logger,
  } as any;
  return { logger, warnings };
}

/** Discover the cache file name the SDK uses for this config. */
async function cacheFileName(extra: Record<string, string> = {}): Promise<string> {
  const d = tempDir();
  await createAuthFacade(oauthConfig(d, extra), {
    fetch: tokenFetch(),
    clock: createTestClock({ start: START }),
  }).getAuthHeaders();
  const files = readdirSync(d);
  expect(files.length).toBe(1);
  return files[0];
}

describe.runIf(posix)('OAuth disk cache hardening (#732)', () => {
  it('uses a SHA-256 based file name', async () => {
    const name = await cacheFileName();
    expect(name).toMatch(/^camunda_oauth_token_cache_[0-9a-f]{64}\.json$/);
  });

  it('gives distinct cache keys to contexts whose fields differ only by delimiter placement', async () => {
    // Any field may contain '|'; shifting it between neighbours must not collide.
    const a = await cacheFileName({ CAMUNDA_TOKEN_AUDIENCE: 'aud|x', CAMUNDA_OAUTH_SCOPE: 'y' });
    const b = await cacheFileName({ CAMUNDA_TOKEN_AUDIENCE: 'aud', CAMUNDA_OAUTH_SCOPE: 'x|y' });
    const c = await cacheFileName({ CAMUNDA_CLIENT_ID: 'id|aud', CAMUNDA_TOKEN_AUDIENCE: 'x' });
    const d = await cacheFileName({ CAMUNDA_CLIENT_ID: 'id', CAMUNDA_TOKEN_AUDIENCE: 'aud|x' });
    expect(new Set([a, b, c, d]).size).toBe(4);
  });

  it('does not write through a symlink planted at the legacy temp name or the final name', async () => {
    const name = await cacheFileName();
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const victimDir = tempDir();
    const tmpVictim = join(victimDir, 'tmp-victim');
    const finalVictim = join(victimDir, 'final-victim');
    writeFileSync(tmpVictim, '');
    writeFileSync(finalVictim, '');
    symlinkSync(tmpVictim, join(dir, `${name}.tmp`));
    symlinkSync(finalVictim, join(dir, name));

    await createAuthFacade(oauthConfig(dir), {
      fetch: tokenFetch('secret-token'),
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();

    expect(readFileSync(tmpVictim, 'utf8')).toBe('');
    expect(readFileSync(finalVictim, 'utf8')).toBe('');
    const st = lstatSync(join(dir, name));
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, name), 'utf8')).toContain('secret-token');
  });

  it('ignores a token planted behind a symlink and fetches a fresh one', async () => {
    const name = await cacheFileName();
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const planted = join(tempDir(), 'planted.json');
    writeFileSync(
      planted,
      JSON.stringify({
        access_token: 'planted-token',
        expires_at_epoch_ms: START + 3_600_000,
        obtained_at_epoch_ms: START,
        oauth_url: 'x',
      })
    );
    symlinkSync(planted, join(dir, name));
    const { logger, warnings } = recordingLogger();
    const fetch = tokenFetch('fresh-token');
    const h = await createAuthFacade(oauthConfig(dir), {
      fetch,
      logger,
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    expect(h.Authorization).toBe('Bearer fresh-token');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join('\n')).not.toContain('planted-token');
  });

  it('refuses a cache directory owned by another user', async () => {
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const realUid = process.getuid!();
    vi.spyOn(process, 'getuid').mockReturnValue(realUid + 4242);
    const { logger, warnings } = recordingLogger();
    const h = await createAuthFacade(oauthConfig(dir), {
      fetch: tokenFetch('tok'),
      logger,
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    expect(h.Authorization).toBe('Bearer tok');
    expect(readdirSync(dir)).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.join('\n')).not.toContain('tok"');
  });

  it('creates a new cache directory with no group or other bits', async () => {
    const dir = join(tempDir(), 'nested', 'cache');
    await createAuthFacade(oauthConfig(dir), {
      fetch: tokenFetch(),
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    expect(existsSync(dir)).toBe(true);
    expect(statSync(dir).mode & 0o077).toBe(0);
  });

  it('works through a symlinked cache directory that points to a safe target', async () => {
    const target = join(tempDir(), 'real');
    mkdirSync(target, { mode: 0o700 });
    const link = join(tempDir(), 'link');
    symlinkSync(target, link);
    await createAuthFacade(oauthConfig(link), {
      fetch: tokenFetch('via-link'),
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    const files = readdirSync(target);
    expect(files.length).toBe(1);
    const fetch2 = tokenFetch('unused');
    const h = await createAuthFacade(oauthConfig(link), {
      fetch: fetch2,
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    expect(h.Authorization).toBe('Bearer via-link');
    expect(fetch2).toHaveBeenCalledTimes(0);
  });
});

describe.runIf(posix)('secureFileCache primitives (#732)', () => {
  const nodeFs = async () =>
    ({
      fs: await import('node:fs'),
      path: await import('node:path'),
      crypto: await import('node:crypto'),
    }) as unknown as import('../src/runtime/platform/types').NodeBuiltins;

  it('refuses a FIFO planted at the cache file name without blocking', async () => {
    const { readSecureFile } = await import('../src/runtime/secureFileCache');
    const { execFileSync } = await import('node:child_process');
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    const r = readSecureFile(await nodeFs(), fifo);
    expect(r.ok).toBe(false);
  });

  it('removes the temp file when writing it fails', async () => {
    const { writeSecureFile } = await import('../src/runtime/secureFileCache');
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const node = await nodeFs();
    const fs = {
      ...node.fs,
      writeFileSync: () => {
        throw new Error('ENOSPC');
      },
    };
    expect(() => writeSecureFile({ ...node, fs } as typeof node, dir, 'f', 'secret')).toThrow(
      'ENOSPC'
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a cache dir under a group/other-writable, non-sticky ancestor', async () => {
    const { prepareCacheDir } = await import('../src/runtime/secureFileCache');
    const parent = tempDir();
    chmodSync(parent, 0o777);
    const r = prepareCacheDir(await nodeFs(), join(parent, 'cache'));
    expect(r.safe).toBe(false);
    chmodSync(parent, 0o1777);
    expect(prepareCacheDir(await nodeFs(), join(parent, 'cache')).safe).toBe(true);
  });

  // Each fixture lives in a private mkdtemp (0700) dir, so these pass under umask 002.
  const tokenJson = JSON.stringify({
    access_token: 'planted-token',
    expires_at_epoch_ms: START + 3_600_000,
    obtained_at_epoch_ms: START,
    oauth_url: 'x',
  });

  it('discards a cache file owned by another uid without reading it', async () => {
    const { readSecureFile } = await import('../src/runtime/secureFileCache');
    const dir = tempDir();
    chmodSync(dir, 0o700);
    const f = join(dir, 'f');
    writeFileSync(f, tokenJson, { mode: 0o600 });
    vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 4242);
    const r = readSecureFile(await nodeFs(), f);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('planted-token');
  });

  it.each([0o620, 0o602, 0o666].map((m) => [m.toString(8), m] as const))(
    'discards a group/other-writable cache file (mode %s) instead of tightening it',
    async (_label, mode) => {
      const { readSecureFile } = await import('../src/runtime/secureFileCache');
      const dir = tempDir();
      chmodSync(dir, 0o700);
      const f = join(dir, 'f');
      writeFileSync(f, tokenJson);
      chmodSync(f, mode);
      const r = readSecureFile(await nodeFs(), f);
      expect(r.ok).toBe(false);
      expect(statSync(f).mode & 0o777).toBe(mode);
    }
  );

  it('fetches a fresh token instead of reusing a group-writable cache file', async () => {
    const name = await cacheFileName();
    const dir = tempDir();
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, name), tokenJson);
    chmodSync(join(dir, name), 0o660);
    const fetch = tokenFetch('fresh-token');
    const h = await createAuthFacade(oauthConfig(dir), {
      fetch,
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    expect(h.Authorization).toBe('Bearer fresh-token');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([0o770, 0o707, 0o777].map((m) => [m.toString(8), m] as const))(
    'does not use a cache dir with unsafe permissions (mode %s)',
    async (_label, mode) => {
      const { prepareCacheDir } = await import('../src/runtime/secureFileCache');
      const dir = join(tempDir(), 'cache');
      mkdirSync(dir);
      chmodSync(dir, mode);
      expect(prepareCacheDir(await nodeFs(), dir).safe).toBe(false);
      expect(statSync(dir).mode & 0o777).toBe(mode);
    }
  );
});
