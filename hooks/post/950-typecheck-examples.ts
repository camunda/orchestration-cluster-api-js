#!/usr/bin/env tsx
/**
 * Post-generation hook: type-check compilable API examples.
 *
 * Runs `tsc --noEmit` against docs/examples/ using a separate tsconfig
 * that maps the package import to source. This catches type-contract
 * regressions flowing in from upstream spec changes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const examplesDir = resolve(root, 'examples');
const tsconfig = resolve(examplesDir, 'tsconfig.json');

if (!existsSync(tsconfig)) {
  console.log('⚠ examples/tsconfig.json not found — skipping example type-check');
  process.exit(0);
}

try {
  // argv array, no shell: the tsconfig path comes from cwd and must not be shell-parsed.
  // Run the TypeScript CLI's JS entry through the current Node binary: `npx` is a
  // `.cmd` shim on Windows, which execFileSync cannot launch without a shell.
  const tscBin = resolve(root, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin, '-p', tsconfig], {
    cwd: root,
    stdio: 'inherit',
    shell: false,
  });
  console.log('✓ API examples type-check passed');
} catch {
  console.error('✗ API examples failed type-check — fix examples/*.ts');
  process.exit(1);
}
