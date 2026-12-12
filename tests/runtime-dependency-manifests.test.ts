/*
 * Guards the SDK's shipped dependency tree against invalid package metadata
 * (issue #665: typed-env@2.0.0 declares `"sideEffects": "false"` as a string,
 * which makes esbuild warn when consumers bundle the SDK).
 *
 * Scoped to the defect class: every package a consumer installs with the SDK
 * (runtime dependencies plus installed peer dependencies, transitively) must
 * have a `sideEffects` field that is a boolean or an array, if present.
 * It also pins the vendoring decision: `typed-env` must not reappear in the
 * dependency tree or as a bare import in src/.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');

interface Manifest {
  name: string;
  version?: string;
  sideEffects?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Manifest;
}

/** Resolve a package's root directory from `fromDir`, or null if not installed. */
function resolvePackageDir(name: string, fromDir: string): string | null {
  const req = createRequire(path.join(fromDir, 'package.json'));
  for (const p of req.resolve.paths(name) ?? []) {
    const candidate = path.join(p, name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
  }
  return null;
}

/** Walk the shipped dependency tree of the SDK manifest. */
function shippedTree(): Map<string, Manifest> {
  const root = readManifest(REPO_ROOT);
  const seen = new Map<string, Manifest>();
  const queue: Array<[string, string]> = Object.keys({
    ...root.dependencies,
    ...root.peerDependencies,
  }).map((n) => [n, REPO_ROOT]);
  while (queue.length) {
    const [name, from] = queue.shift() as [string, string];
    const dir = resolvePackageDir(name, from);
    if (!dir) continue; // optional peer not installed
    const real = fs.realpathSync(dir);
    if (seen.has(real)) continue;
    const m = readManifest(real);
    seen.set(real, m);
    for (const dep of Object.keys({
      ...m.dependencies,
      ...m.optionalDependencies,
      ...m.peerDependencies,
    })) {
      queue.push([dep, real]);
    }
  }
  return seen;
}

describe('shipped dependency manifests', () => {
  it('declares sideEffects only as a boolean or an array', () => {
    const invalid = [...shippedTree().values()]
      .filter(
        (m) =>
          'sideEffects' in m && typeof m.sideEffects !== 'boolean' && !Array.isArray(m.sideEffects)
      )
      .map((m) => `${m.name}@${m.version}: sideEffects=${JSON.stringify(m.sideEffects)}`);
    expect(invalid).toEqual([]);
  });

  it('does not depend on typed-env (vendored in src/vendor/typed-env)', () => {
    const root = readManifest(REPO_ROOT);
    expect(Object.keys({ ...root.dependencies, ...root.peerDependencies })).not.toContain(
      'typed-env'
    );
    const names = [...shippedTree().values()].map((m) => m.name);
    expect(names).not.toContain('typed-env');
  });

  it('has no bare typed-env imports in src/', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.ts$/.test(e.name) &&
          /from\s+['"]typed-env['"]/.test(fs.readFileSync(p, 'utf8'))
        )
          offenders.push(path.relative(REPO_ROOT, p));
      }
    };
    walk(path.join(REPO_ROOT, 'src'));
    expect(offenders).toEqual([]);
  });
});
