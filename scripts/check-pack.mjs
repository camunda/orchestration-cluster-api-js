#!/usr/bin/env node
// Checks the package as it is published: `npm pack`s the built dist/, unpacks the
// tarball into a scratch project and verifies (issue #1115):
//
//   1. size budget  — the unpacked size stays under MAX_UNPACKED_BYTES, so the
//                     duplicated CommonJS build / dead source maps can't return unnoticed
//   2. no .map      — no source map is published (they pointed at ../src/*.ts, which is
//                     not in the package, and carry no sourcesContent)
//   3. load smoke   — every package.json "exports" entry loads under require() and import()
//                     from the installed tarball (not from dist/ in the repo)
//   4. identity     — the CommonJS entries share one copy of the runtime, so a client
//                     created through "." is an instance of the CamundaCore from "./fn"
//   5. publint and @arethetypeswrong/cli over the tarball; errors fail the check
//
// Run after a build: `npm run compile && npm run check:pack`.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MAX_UNPACKED_BYTES = 14 * 1024 * 1024;

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tmp = mkdtempSync(join(tmpdir(), 'check-pack-'));
let failed = false;
const fail = (msg) => {
  failed = true;
  console.log(`✗ ${msg}`);
};
const ok = (msg) => console.log(`✓ ${msg}`);

try {
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', '--json', '--pack-destination', tmp], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  );
  const tarball = join(tmp, packed.filename);
  const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;
  console.log(
    `npm pack: ${packed.filename} ${mb(packed.size)} packed, ${mb(packed.unpackedSize)} unpacked, ${packed.entryCount} files`
  );

  // 1. size budget
  if (packed.unpackedSize > MAX_UNPACKED_BYTES) {
    fail(
      `unpacked size ${mb(packed.unpackedSize)} exceeds the budget of ${mb(MAX_UNPACKED_BYTES)}`
    );
  } else ok(`unpacked size within the ${mb(MAX_UNPACKED_BYTES)} budget`);

  // 2. no source maps
  const maps = packed.files.filter((f) => f.path.endsWith('.map'));
  if (maps.length) fail(`${maps.length} source map(s) published, e.g. ${maps[0].path}`);
  else ok('no source maps published');

  // Install the tarball into a scratch project. Runtime and peer dependencies are
  // linked from this repo's node_modules, so no network is needed.
  const project = join(tmp, 'project');
  const pkgDir = join(project, 'node_modules', ...pkg.name.split('/'));
  mkdirSync(pkgDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarball, '-C', pkgDir, '--strip-components=1']);
  writeFileSync(join(project, 'package.json'), '{"name":"check-pack","private":true}\n');
  for (const dep of [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]) {
    symlinkSync(join(root, 'node_modules', dep), join(project, 'node_modules', dep), 'dir');
  }
  const unpackedMaps = readdirSync(join(pkgDir, 'dist'), { recursive: true }).filter((f) =>
    String(f).endsWith('.map')
  );
  if (unpackedMaps.length) fail(`source maps present in the unpacked tarball: ${unpackedMaps[0]}`);

  // 3 + 4. load every export from the installed package, both ways.
  const specs = Object.keys(pkg.exports).map((s) =>
    s === '.' ? pkg.name : `${pkg.name}${s.slice(1)}`
  );
  const smokeCjs = `
const specs = ${JSON.stringify(specs)};
for (const s of specs) {
  const m = require(s);
  if (Object.keys(m).length === 0) throw new Error('require(' + s + ') has no exports');
}
const { createCamundaClient } = require('${pkg.name}');
const { CamundaCore } = require('${pkg.name}/fn');
const client = createCamundaClient({ config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' } });
if (!(client instanceof CamundaCore)) throw new Error('CommonJS: client from "." is not an instance of CamundaCore from "./fn"');
console.log('require ok: ' + specs.length + ' entries; shared class identity across entries');
`;
  const smokeEsm = `
const specs = ${JSON.stringify(specs)};
for (const s of specs) {
  const m = await import(s);
  if (Object.keys(m).length === 0) throw new Error('import(' + s + ') has no exports');
}
const { createCamundaClient } = await import('${pkg.name}');
const { CamundaCore } = await import('${pkg.name}/fn');
const client = createCamundaClient({ config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' } });
if (!(client instanceof CamundaCore)) throw new Error('ESM: client from "." is not an instance of CamundaCore from "./fn"');
console.log('import ok: ' + specs.length + ' entries; shared class identity across entries');
`;
  writeFileSync(join(project, 'smoke.cjs'), smokeCjs);
  writeFileSync(join(project, 'smoke.mjs'), smokeEsm);
  // Each entry evaluated alone in a fresh process ("sideEffects": false must not
  // hide a load-order dependency between entries).
  const single = specs.flatMap((s) => [
    ['-e', `require(${JSON.stringify(s)})`],
    ['--input-type=module', '-e', `await import(${JSON.stringify(s)})`],
  ]);
  const run = (label, args) => {
    try {
      const out = execFileSync('node', args, {
        cwd: project,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (out.trim()) ok(out.trim());
      return true;
    } catch (e) {
      fail(
        `${label}: ${String(e.stderr || e.message)
          .trim()
          .split('\n')
          .slice(0, 6)
          .join('\n  ')}`
      );
      return false;
    }
  };
  run('CommonJS smoke', ['smoke.cjs']);
  run('ESM smoke', ['smoke.mjs']);
  let alone = 0;
  for (const args of single) if (run(`load ${args.at(-1)}`, args)) alone++;
  if (alone === single.length)
    ok(`each entry loads alone under require() and import() (${alone} loads)`);

  // 5. publint + attw on the tarball
  if (run('publint', [join(root, 'node_modules/publint/src/cli.js'), tarball, '--level', 'error']))
    ok('publint: no errors');
  // The `node16` profile skips node10 resolution (subpath exports need node16+ /
  // bundler resolution). `false-esm` is the pre-existing shared `types` condition
  // that serves the .d.ts to require() — tracked in #1116.
  if (
    run('attw', [
      join(root, 'node_modules/@arethetypeswrong/cli/dist/index.js'),
      tarball,
      '--profile',
      'node16',
      '--ignore-rules',
      'false-esm',
      '--format',
      'table-flipped',
    ])
  )
    ok('attw: no problems');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log('\ncheck-pack: FAILED');
  process.exit(1);
}
console.log('\ncheck-pack: OK');
