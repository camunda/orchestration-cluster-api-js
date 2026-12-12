import * as fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthFacade } from '../src/runtime/auth';
import { createTestClock } from '../src/runtime/clock';
import type { Logger } from '../src/runtime/logger';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Token disk cache robustness (#740, port of camunda/camunda-8-js-sdk#927):
 * 1. entries from other SDK versions / corrupt files are upgraded or discarded once;
 * 2. cache file names stay short and portable whatever the client id;
 * 3. a cache that can't be written or cleared is disabled once, with one warning.
 */

const START = 1_700_000_000_000;
const posix = process.platform !== 'win32';
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'camunda-oauth-compat-'));
  fs.chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}
function cfg(cacheDir: string, extra: Record<string, string> = {}) {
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
function tokenFetch(token = 'fresh-token', expiresIn = 3600) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ access_token: token, expires_in: expiresIn }),
  })) as any;
}
function recordingLogger() {
  const warnings: string[] = [];
  const logger: Logger = {
    level: () => 'debug',
    setLevel: () => {},
    setTransport: () => {},
    error: () => {},
    warn: (...a: any[]) => warnings.push(a.map(String).join(' ')),
    info: () => {},
    debug: () => {},
    trace: () => {},
    silly: () => {},
    code: () => {},
    scope: () => logger,
  } as any;
  return { logger, warnings };
}
async function fileNameFor(extra: Record<string, string> = {}) {
  const d = tempDir();
  await createAuthFacade(cfg(d, extra), {
    fetch: tokenFetch(),
    clock: createTestClock({ start: START }),
  }).getAuthHeaders();
  return readdirSync(d)[0];
}

describe.runIf(posix)('token disk cache compatibility (#740)', () => {
  it.each([
    ['corrupt JSON', '{not json'],
    ['unknown shape', JSON.stringify({ foo: 'bar' })],
    ['array', '[]'],
    ['no expiry', JSON.stringify({ access_token: 'stale', oauth_url: 'x' })],
    ['non-numeric expiry', JSON.stringify({ access_token: 'stale', expiry: 'soon' })],
  ])('discards a cache file with %s once and fetches a fresh token', async (_, content) => {
    const name = await fileNameFor();
    const dir = tempDir();
    writeFileSync(join(dir, name), content, { mode: 0o600 });
    const { logger, warnings } = recordingLogger();
    const fetch = tokenFetch('fresh-token');
    const auth = createAuthFacade(cfg(dir), {
      fetch,
      logger,
      clock: createTestClock({ start: START }),
    });
    expect(readdirSync(dir)).toEqual([]); // discarded at load
    for (let i = 0; i < 3; i++) {
      expect((await auth.getAuthHeaders()).Authorization).toBe('Bearer fresh-token');
    }
    expect(fetch).toHaveBeenCalledTimes(1); // no re-fetch loop
    expect(warnings.filter((w) => w.includes('discarded'))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, name), 'utf8')).access_token).toBe('fresh-token');
  });

  it('reads an entry with an old numeric `expiry` marker without re-fetching', async () => {
    const name = await fileNameFor();
    const dir = tempDir();
    writeFileSync(
      join(dir, name),
      JSON.stringify({ access_token: 'legacy-token', expiry: START + 3_600_000 }),
      { mode: 0o600 }
    );
    const fetch = tokenFetch();
    const h = await createAuthFacade(cfg(dir), {
      fetch,
      clock: createTestClock({ start: START }),
    }).getAuthHeaders();
    expect(h.Authorization).toBe('Bearer legacy-token');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps cache file names under 255 bytes and portable for any client id', async () => {
    const ids = ['id', 'x'.repeat(1000), 'a/b\\c:d*e?f"g<h>i|j', 'ünïcødé-🔑-'.repeat(40), '..'];
    for (const id of ids) {
      const name = await fileNameFor({ CAMUNDA_CLIENT_ID: id });
      expect(Buffer.byteLength(name)).toBeLessThan(255);
      expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
    }
  });

  it('disables the disk cache once when it cannot be written', async () => {
    const dir = tempDir();
    const { logger, warnings } = recordingLogger();
    // Short-lived tokens force repeated refreshes (and so repeated persist attempts).
    const fetch = tokenFetch('tok', 1);
    const clock = createTestClock({ start: START });
    const auth = createAuthFacade(cfg(dir), { fetch, logger, clock });
    fs.chmodSync(dir, 0o500); // read-only: writes fail with EACCES
    try {
      for (let i = 0; i < 3; i++) {
        expect((await auth.getAuthHeaders()).Authorization).toBe('Bearer tok');
        await clock.advance(10_000);
      }
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(warnings.filter((w) => w.includes('disk cache disabled'))).toHaveLength(1);
    // Writable again, but the disk cache stays off: later refreshes never write.
    await clock.advance(10_000);
    await auth.getAuthHeaders();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('disables the disk cache once when an entry cannot be removed', async () => {
    const dir = tempDir();
    const { logger, warnings } = recordingLogger();
    const fetch = tokenFetch('tok');
    const auth = createAuthFacade(cfg(dir), {
      fetch,
      logger,
      clock: createTestClock({ start: START }),
    });
    await auth.getAuthHeaders();
    fs.chmodSync(dir, 0o500); // unlink fails with EACCES
    try {
      for (let i = 0; i < 3; i++) {
        auth.clearCache({ disk: true, memory: true });
        await auth.getAuthHeaders();
      }
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(warnings.filter((w) => w.includes('disk cache disabled'))).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(4);
    // Writable again, but the disk cache stays off: a later clear never removes the entry.
    const before = readdirSync(dir);
    expect(before).toHaveLength(1);
    auth.clearCache({ disk: true, memory: true });
    expect(readdirSync(dir)).toEqual(before);
    await auth.getAuthHeaders();
    expect(readdirSync(dir)).toEqual(before);
  });
});
