/**
 * Generation pipeline orchestrator.
 *
 * Runs numbered hooks in lexicographic order:
 *   hooks/pre/*   → preprocessing before openapi-ts generation
 *   (openapi-ts)  → code generation via @hey-api/openapi-ts
 *   hooks/post/*  → postprocessing and enrichment of generated code
 *
 * Each hook is a standalone .ts file executed via tsx.
 * Numbering controls execution order (100, 200, …).
 *
 * Usage:
 *   tsx scripts/run-pipeline.ts           # full pipeline (pre + generate + post + test)
 *   tsx scripts/run-pipeline.ts --no-test # skip tests at the end
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const HOOKS_DIR = path.join(ROOT, 'hooks');
const skipTest = process.argv.includes('--no-test');

function discoverHooks(phase: string): string[] {
  const dir = path.join(HOOKS_DIR, phase);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => path.join(dir, f));
}

function runHook(hookPath: string): void {
  const rel = path.relative(ROOT, hookPath);
  console.log(`\n▸ ${rel}`);
  runFile('tsx', [rel]);
}

// Resolve a locally installed CLI to its JavaScript entry point (from the
// package's `bin` field). npm's node_modules/.bin entries are `.cmd` shims on
// Windows, which execFileSync cannot launch without a shell, so we run the JS
// entry through the current Node binary instead — portable and still shell-free.
function resolveBin(pkg: string, bin: string = pkg): string {
  const pkgDir = path.join(ROOT, 'node_modules', pkg);
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const entry = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[bin];
  if (typeof entry !== 'string') {
    throw new Error(`[pipeline] ${pkg} does not declare a "${bin}" bin entry`);
  }
  return path.join(pkgDir, entry);
}

const BIN_PACKAGES: Record<string, string> = {
  tsx: 'tsx',
  'openapi-ts': '@hey-api/openapi-ts',
  tsup: 'tsup',
  vitest: 'vitest',
};

// Commands are spawned with an argv array and no shell, so paths derived from
// the environment (cwd, hook file names) are never shell-parsed.
function runFile(cli: string, args: string[], env: NodeJS.ProcessEnv = process.env): void {
  const pkg = BIN_PACKAGES[cli];
  if (!pkg) throw new Error(`[pipeline] unknown CLI: ${cli}`);
  execFileSync(process.execPath, [resolveBin(pkg, cli), ...args], {
    cwd: ROOT,
    stdio: 'inherit',
    env,
    shell: false,
  });
}

function runCommand(label: string, file: string, args: string[], env?: NodeJS.ProcessEnv): void {
  console.log(`\n▸ ${label}`);
  runFile(file, args, env);
}

// ── Pipeline ──────────────────────────────────────────────
const preHooks = discoverHooks('pre');
const postHooks = discoverHooks('post');

console.log(
  `[pipeline] ${preHooks.length} pre hooks, ${postHooks.length} post hooks${skipTest ? ' (tests skipped)' : ''}`
);

// 1. Pre-generation hooks
for (const h of preHooks) runHook(h);

// 2. Code generation (openapi-ts)
runCommand('openapi-ts', 'openapi-ts', [
  '-i',
  './external-spec/bundled/rest-api.bundle.json',
  '-o',
  'src/gen',
]);

// 3. Post-generation hooks
for (const h of postHooks) runHook(h);

// 4. Build threadWorkerEntry so that threaded worker tests can locate the compiled entry
runCommand('build threadWorkerEntry', 'tsup', [
  'src/runtime/threadWorkerEntry.ts',
  '--format',
  'esm,cjs',
  '--sourcemap',
  '--out-dir',
  'dist',
  '--no-splitting',
]);

// 5. Tests
if (!skipTest) {
  runCommand(
    'test',
    'vitest',
    ['run', '--passWithNoTests', '--exclude', 'tests-integration/', '--exclude', 'camundacon/**'],
    { ...process.env, CAMUNDA_SDK_INTEGRATION: '0' }
  );
}

console.log('\n[pipeline] ✓ complete');
