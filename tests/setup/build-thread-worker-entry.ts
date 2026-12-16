import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plain .mjs script without type declarations
import { stripSourcemapContent } from '../../scripts/strip-sourcemap-content.mjs';

/**
 * Vitest globalSetup for unit runs: compile `dist/threadWorkerEntry.js`.
 *
 * Threaded-worker tests spawn worker_threads that load this compiled entry.
 * Without it, every threaded test waits out its full `waitFor` window and the
 * file appears to hang (camunda/orchestration-cluster-api-js#1016). Building it
 * here (≈2 s) means a bare `npx vitest run <file>` works on a fresh checkout,
 * and the entry is never stale relative to `src/`.
 */
export default function setup(): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const tsup = path.join(
    root,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsup.cmd' : 'tsup'
  );
  const res = spawnSync(
    tsup,
    [
      'src/runtime/threadWorkerEntry.ts',
      '--external',
      '#platform',
      '--format',
      'esm,cjs',
      '--sourcemap',
      '--out-dir',
      'dist',
      '--no-splitting',
      '--silent',
    ],
    { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' }
  );
  if (res.status !== 0) {
    throw new Error(
      `globalSetup: failed to build dist/threadWorkerEntry.js (exit ${res.status ?? res.signal}); threaded worker tests cannot run`
    );
  }
  // Keep the published-artifact invariant (issue #146): release.yml runs unit
  // tests after `compile`, so this rebuild must not re-embed sourcesContent.
  stripSourcemapContent(path.join(root, 'dist'));
}
