#!/usr/bin/env node
// Tree-shaking gate for the BUILT package (issue #537, phase 2).
//
// For every runtime export of every public entry point, bundle a consumer that
// imports ONLY that export (browser, minified, `#platform` via package.json
// "imports") and check its size against a budget. This guards the whole class of
// defect: any import-time cost (a top-level call, a namespace IIFE, a class with
// static initialisers) that bundlers cannot drop inflates every export's bundle
// at once and trips the budget — not just the export that introduced it.
//
// Heavy exports that genuinely carry a lot of code (the client classes) get an
// explicit, reviewed budget in HEAVY below. Everything else gets DEFAULT_BUDGET.
//
// The per-operation entry point (`./fn`, issue #537 phase 2b) is measured
// differently — see FN below: what a consumer of one operation actually ships.
//
// Usage: node scripts/check-tree-shaking.mjs [--report]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const report = process.argv.includes('--report');

/** Minified-bytes budget for an export that does not appear in HEAVY. */
const DEFAULT_BUDGET = 8 * 1024;
/**
 * Reviewed budgets (minified bytes) for exports that legitimately pull in a lot.
 * The client constructors carry the full typed client (~270 methods + runtime);
 * measured ~527 KB on introduction. Zod schemas stay in a lazily loaded chunk —
 * if they ever got eagerly pulled in, these would jump to ~930 KB and trip.
 */
// Raised to 608 KB for deep output redaction of every log/support-log sink (#784): ~601 KB.
// Raised to 616 KB for the contract kernel (#772) that now drives the HTTP gate, job-command
// retry and worker activation: the effect client measured ~610 KB.
// Raised to 624 KB when Falcon send-time endpoint checks (#843) landed on top of the
// #820 redaction hardening: the effect client measured ~616.5 KB.
// Raised to 632 KB for the handler/settle contract machines (#875): the effect client
// measured ~625 KB.
// Raised to 640 KB when #470 (HTTP retry telemetry, traceparent, /effect observability)
// merged with #469 (Config-based effect layer): together the effect client measured ~638 KB.
// Raised to 672 KB when upstream added getCase (camunda/camunda c48a41876e): CI generates
// from the live upstream spec, and ./effect layerFromConfig measured 655,509 B (640 KB + 149 B).
// The extra headroom covers a few more upstream operations until the spec is synced by PR (#988).
// The client-shared 401/403 activation backoff (#964) adds ~2 KB and fits in this headroom.
// Raised to 676 KB when the #1013 cross-layer auth redaction merged with #1052/#1075/#1077:
// ./effect layerFromConfig measured 690,742 B (~674.6 KB).
// Raised to 680 KB for the Falcon job-command field mapping and tenant-scope checks (#1090):
// ./effect layerFromConfig measured 692,613 B (~676.4 KB).
// Raised to 688 KB for the client-wide job-lease registry (#1025): ./effect layerFromConfig
// measured 698,135 B (~681.8 KB), up ~10.4 KB from 687,441 B.
// Raised to 692 KB when #1025 merged with #1013/#1085/#1095: ./effect layerFromConfig
// measured 707,293 B (~690.7 KB).
// Raised to 696 KB when #1025 merged with #1090: ./effect layerFromConfig
// measured 708,961 B (~692.3 KB).
// Raised to 700 KB for the job-lease review follow-ups (#1096: narrowed registry
// rescans, pre-send tracking): ./effect layerFromConfig measured 713,068 B (~696.4 KB).
// Raised to 700 KB for the initiation limiter config keys (#1072): ./effect layerFromConfig
// measured 713,637 B (~696.9 KB).
const CLIENT_BUDGET = 700 * 1024;
// Raised to 1152 KB by #967: the metadata now carries every component schema
// (camunda-schema-bundler 2.8.0, metadata schemaVersion 2.2.0) plus parameter docs;
// measured ~916 KB min (~123 KB gz).
// Since #975 that is only the budget of the combined `specMetadata` object (~916.6 KB
// min, ~123 KB gz): the operations and the schemas are separate generated modules.
const SPEC_METADATA_BUDGET = 1152 * 1024;
// #975: operation lookups reach only the operations module (no component schemas):
// measured ~407 KB min (~46 KB gz).
const SPEC_OPERATIONS_BUDGET = 448 * 1024;
// #975: schema functions reach only the component-schemas module: measured ~510 KB
// min (~78 KB gz).
const SPEC_SCHEMAS_BUDGET = 576 * 1024;
/** Effect job-worker exports (see HEAVY): measured ~8.7 KB minified. */
const EFFECT_WORKER_BUDGET = 10 * 1024;
const HEAVY = {
  // Issue #537's headline acceptance criterion: importing only `isSdkError` must
  // cost about 0.2 KB, not 24 KB. Pin it well under the default budget so the
  // gate trips long before it drifts back toward the pre-fix size.
  '. isSdkError': 1024,
  '. default': CLIENT_BUDGET,
  '. CamundaClient': CLIENT_BUDGET,
  '. CamundaClientBase': CLIENT_BUDGET,
  '. createCamundaClient': CLIENT_BUDGET,
  '. createCamundaClientLoose': CLIENT_BUDGET,
  '. createCamundaResultClient': CLIENT_BUDGET,
  './effect layer': CLIENT_BUDGET,
  // The Effect job-worker entry points carry the worker loop, its metrics (job counters and
  // handler-duration histogram) and the activation-generation cleanup for superseded jobs (#782).
  // When #782 merged on top of the worker metrics, they measured ~8.7 KB minified (~3.1 KB gz).
  './effect createCamundaEffectWorker': EFFECT_WORKER_BUDGET,
  './effect runWorkerLoop': EFFECT_WORKER_BUDGET,
  './effect workerLayer': EFFECT_WORKER_BUDGET,
  './effect createCamundaEffectClient': CLIENT_BUDGET,
  // Builds the full effect client from a Config-resolved configuration (#469).
  './effect layerFromConfig': CLIENT_BUDGET,
  // Resolves every SCHEMA key through Effect `Config`, so it carries the full config
  // schema table: measured ~11.7 KB on introduction (#469); ~16.4 KB (16,781 B) once the
  // transport pool overflow / max-wait keys were added (#1071).
  // Raised for the three initiation limiter keys (#1072): measured 16,986 B on its own.
  // 18 KB: both combined (#1071 merged with #1072): measured 17,721 B.
  './effect camundaConfig': 18 * 1024,
  // The operation metadata map (issue #777) is one object literal with an entry
  // per REST operation (~254); it is the payload of `./operations`, so it cannot
  // shrink below its own size. Measured ~48 KB min on introduction.
  './operations operations': 64 * 1024,
  './operations buildOperationPath': 64 * 1024,
  './operations buildOperationUrl': 64 * 1024,
  './operations buildOperationRequest': 64 * 1024,
  // `./spec-metadata` (issue #795) is camunda-schema-bundler's spec-metadata.json
  // passed through verbatim. Measured ~322 KB min on introduction, ~916 KB with
  // component schemas (#967). Since #975 it is split into an operations module and
  // a schemas module; each export is budgeted for what it reaches. The operations
  // budget is well under the combined size, so an operation lookup that pulled the
  // schemas back in would trip it.
  './spec-metadata specMetadata': SPEC_METADATA_BUDGET,
  './spec-metadata getOperationMetadata': SPEC_OPERATIONS_BUDGET,
  './spec-metadata hasOperationMetadata': SPEC_OPERATIONS_BUDGET,
  './spec-metadata getComponentSchema': SPEC_SCHEMAS_BUDGET,
  './spec-metadata resolveSchemaRef': SPEC_SCHEMAS_BUDGET,
  './spec-metadata getSchemaFields': SPEC_SCHEMAS_BUDGET,
  // `./spec-schemas` (#975): the component schemas alone.
  './spec-schemas schemas': SPEC_SCHEMAS_BUDGET,
  './spec-schemas getComponentSchema': SPEC_SCHEMAS_BUDGET,
  './spec-schemas resolveSchemaRef': SPEC_SCHEMAS_BUDGET,
  './spec-schemas getSchemaFields': SPEC_SCHEMAS_BUDGET,
};

/**
 * `./fn`: standalone per-operation functions over a shared core. Measured as a
 * consumer bundle WITHOUT code splitting, so it counts everything the operation can
 * ever load — including its lazily imported zod schemas — and none of the
 * operations it does not use:
 *
 *  - the core (`createCamundaCore` / `CamundaCore`) against FN.coreBudget;
 *  - every operation as the increment of `{ createCamundaCore, op }` over the
 *    core, against FN.opBudget. An operation that reached the whole schema module
 *    (or another operation's code) would add ~700 KB and trip this.
 *
 * Measured on introduction: core ~138 KB; operations add 4–60 KB (median ~31 KB,
 * activateJobs largest: it carries job-action enrichment); all 244 operations
 * together ~863 KB. Core raised to 168 KB for bounded request-body credential
 * inspection in HTTP telemetry (#784): ~161 KB at the time.
 */
const FN = {
  subpath: './fn',
  coreExports: ['createCamundaCore', 'CamundaCore'],
  // 168 KB: value-based secret redaction in every encoding (#762) adds ~2.6 KB to the core
  // (auth boundary + telemetry share src/runtime/secretRedaction.ts).
  // 176 KB: deep redaction of every log and support-log argument, error cause chains
  // included (#784), took the core to ~170 KB.
  // 180 KB: redacting Error metadata, symbols, callables, logger scope/code and the
  // support-log preamble, plus bounded stream reads (#820), took the core to ~177 KB.
  // 180 KB: send-time endpoint checks and refusal of sends through a superseded
  // client (#843) took the core to ~176.2 KB.
  // 184 KB: Falcon over mTLS / custom CA via `ws` (#873) — shared TLS material between the
  // REST dispatcher and the socket, and the selection's ws-availability check — took the
  // core to ~180.3 KB.
  // 184 KB: job-command no-ack reporting for the settle machine (#875): ~180 KB.
  // 185 KB: CAMUNDA_TENANT_IDS for multi-tenant job activation (#180). The core only carries
  // the schema entry and a raw comma split (~120 B); trimming and resolution live in the
  // worker modules. That left the core ~26 B over 184 KB (~188.44 KB).
  // 186 KB: OAuth token cache compatibility (#740) — validating/upgrading cached entries
  // and disabling the disk cache after a write/remove failure — took the core to ~185.2 KB.
  // 187 KB: large-secret redaction (#853) — capping over-long input before any secret
  // fragment and keeping prefixes whose trailing escape cannot encode the next character —
  // took the core to ~186.4 KB.
  // 188 KB: #853 redaction safety boundary — the frontier walk that keeps truncated output free
  // of secret fragments, and the documented output-length work bound — took the core to ~187.1 KB.
  // 188 KB: HTTP retry telemetry events, traceparent on HTTP events and caller-supplied
  // OperationOptions.headers (#470), framework-neutral hooks the /effect metrics and
  // tracing consume, took the core to ~185 KB.
  // 189 KB: the vendored typed-env (#945) and the linear-time REST address trim that
  // replaces a ReDoS-prone regex (code scanning #28/#29) took the core to ~188.05 KB.
  // 190 KB: deferred, lazily materialized stacks for retried/backpressure errors (#989)
  // took the core ~336 B over 189 KB (~189.3 KB).
  // 195 KB: bring-your-own auth provider (#4) — per-request provider headers, and the single
  // redaction boundary that pins provider values for in-flight requests (SDK client and the
  // Falcon topology probe) and sanitizes their errors/bodies — took the core to ~194.3 KB
  // (198,960 B).
  // 200 KB: merging main (Falcon leased activation, backpressure follow-ups) took the core to
  // ~196 KB (200,756 B) with #4's changes.
  // 192 KB: fail-fast initiating calls on 429/503 with a typed BackpressureSdkError and the
  // CAMUNDA_SDK_INITIATION_RETRY_BACKPRESSURE opt-in (#1023) took the core to ~191.2 KB.
  // 200 KB (unchanged): #1028 moved the provider redaction out of CamundaCore into
  // src/runtime/providerRedaction.ts. It cannot be loaded only when an authProvider is set:
  // the redaction fetch layer is installed synchronously in the constructor and configure()
  // (a provider can be added later), and this unsplit measurement inlines a dynamic import
  // anyway. The core measures ~198 KB (202,784 B) after merging #1023.
  // 201 KB: refusing malformed provider headers on direct fetch with a fixed message, and
  // redacting unpinned transport errors while a provider is set (#1017), took the core to
  // ~200.1 KB (204,907 B).
  // 201 KB: syncing the contract kernel with the shared traces (#1050) — the HTTP gate
  // transitions the core's backpressure manager reaches — took the core to ~200.02 KB
  // (204,823 B).
  // 203 KB: not retrying creates after an unknown outcome plus the `retryUnknownOutcome`
  // opt-in (#1051), on top of the kernel sync above, took the core to ~202.5 KB (207,386 B).
  // 205 KB: adopting Ada's http_gate kernel (#1052: recovery windows, floor backoff, forwarded
  // client random source) on top of #1050 and #1051 took the core to ~204.3 KB (209,247 B).
  // 206 KB: classifying pre-connect fetch validation errors (invalid URL, including one raised by
  // a followed redirect's Location) as not sent / outcome-unknown (#1075), merged with the Ada
  // defaults contract (#1077), took the core to ~205.5 KB (210,469 B).
  // 205 KB: cross-layer redaction of transport errors and error bodies for every auth layer,
  // including the send-time secret snapshot taken before telemetry hooks run (#1013), took the
  // core to ~204.4 KB (209,282 B).
  // 206 KB: keeping byte-stream (BYOB) support and the response `type`/`url`/`redirected`
  // metadata on redacted responses (#1013) took the core to ~205.4 KB (210,291 B).
  // 209 KB: #1013 (cross-layer redaction) merged with #1052/#1075/#1077 took the core to
  // ~208.8 KB (213,794 B).
  // 217 KB: the client-wide job-lease registry (#1025) — per-key activation records, timeout
  // invalidation, batch barrier, outstanding/lost activation tracking — took the core to
  // ~215.7 KB (220,906 B).
  // 219 KB: the registry's per-type activation send gate for unfenced retries (rule 9),
  // overlap tombstones and Falcon acknowledgement bookkeeping took it to ~218.4 KB (223,655 B).
  // 220 KB: cancellable activation gate waits and the unknown-settlement warning (#1025 review)
  // took it to ~219.1 KB (224,389 B).
  // 223 KB: #1025 merged with #1013/#1085/#1095 took it to ~222.6 KB (227,926 B).
  // 224 KB: the review round 14 lease-registry fixes (#1025: header cap, parked pinned
  // headers, stream retirement) took it to ~223.0 KB (228,381 B).
  // 226 KB: job-lease batch completion (#1087) — background batch-status polling with capped
  // backoff that lowers a completed batch's barrier — took it to ~224.6 KB (229,977 B).
  // 227 KB: opt-in max age for parked pending lease invalidations (#1098,
  // `jobLeaseMaxPendingAgeMs`) took it to ~226.6 KB (232,004 B).
  // 228 KB: the initiation limiter config keys (#1072) merged with main's Falcon link config
  // readers took it to ~226.7 KB (232,124 B).
  // 228 KB: fencing 401 resends with SDK-injected credentials (#1123) — retained-body bounds,
  // send-guard bookkeeping and auth-header normalisation — took it to ~227.1 KB (232,500 B).
  // 230 KB: #1123 merged with #1072 (both 228 KB raises above) took it to ~228.9 KB (234,394 B).
  // 229 KB: both of the above combined (#1098 merged with #1072).
  // 232 KB: the kernel transport pool machine and its admission adapter, which every REST
  // call goes through (#1071), took it to ~230.7 KB (236,212 B).
  // 234 KB: holding the pool permit until the response body ends, the post-admission send
  // guard recheck and single OAuth admission (#1071 review) took it to ~232.2 KB (237,761 B).
  // 238 KB: #1071 merged with #1098 and #1072 took it to ~236.3 KB (242,008 B).
  // 232 KB: #1123 merged with #1098 and #1072 took it to ~230.1 KB (235,591 B).
  // 240 KB: #1071 merged with #1123, #1098 and #1072 took it to ~238.5 KB (244,273 B).
  // 242 KB: the pool-rejected job-command retry (#1154), with its retry-disabled, onRetry and
  // abortable-backoff handling, took it to ~240.1 KB (245,859 B).
  // 244 KB: enforcing the initiation limiter and driving lease, settle and initiation retry
  // from the kernel machines (#1183) took it to ~243.5 KB (249,365 B).
  coreBudget: 244 * 1024,
  opBudget: 96 * 1024,
};

const require = createRequire(import.meta.url);
/** Runtime file for an exports condition: a string or a `{ types, default }` object. */
const runtimeOf = (cond) => (typeof cond === 'string' ? cond : cond.default);

let failed = false;
const rows = [];

/** Minified size of a consumer bundle importing `names` from `entryFile` (no splitting). */
async function unsplitSize(entryFile, names) {
  const contents = `import { ${names.join(', ')} } from ${JSON.stringify(entryFile)}; console.log(${names.join(', ')});`;
  const r = await build({
    absWorkingDir: root,
    stdin: { contents, resolveDir: root, loader: 'js' },
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    tsconfigRaw: '{}',
    external: Object.keys(pkg.peerDependencies ?? {}),
    logLevel: 'silent',
  });
  return r.outputFiles[0].contents;
}

if (!pkg.exports[FN.subpath]) {
  console.log(`✗ missing per-operation entry point: package.json exports["${FN.subpath}"]`);
  failed = true;
}

for (const [subpath, target] of Object.entries(pkg.exports)) {
  if (subpath === FN.subpath) {
    const entryFile = join(root, runtimeOf(target.import));
    const names = Object.keys(await import(pathToFileURL(entryFile).href)).sort();
    for (const c of FN.coreExports) {
      if (!names.includes(c)) {
        console.log(`✗ ${FN.subpath} does not export ${c}`);
        failed = true;
      }
    }
    const core = await unsplitSize(entryFile, [FN.coreExports[0]]);
    for (const name of names) {
      const isCore = FN.coreExports.includes(name);
      const bytes = await unsplitSize(entryFile, isCore ? [name] : [FN.coreExports[0], name]);
      const size = isCore ? bytes.length : bytes.length - core.length;
      const budget = isCore ? FN.coreBudget : FN.opBudget;
      const ok = size <= budget;
      if (!ok) failed = true;
      const label = isCore ? name : `+${name}`;
      const gz = gzipSync(bytes).length - (isCore ? 0 : gzipSync(core).length);
      rows.push({ key: `${subpath} ${label}`, size, gz, budget, ok });
    }
    continue;
  }
  const entryFile = join(root, runtimeOf(target.import));
  // Optional peers (e.g. `effect`) must be installed for the entry to load; skip
  // the value-export enumeration gracefully if they are not.
  let names;
  try {
    names = Object.keys(await import(pathToFileURL(entryFile).href));
  } catch {
    names = Object.keys(require(join(root, runtimeOf(target.require))));
  }
  for (const name of names.sort()) {
    const key = `${subpath} ${name}`;
    const contents = `import { ${name} as __probe } from ${JSON.stringify(entryFile)}; console.log(__probe);`;
    const r = await build({
      absWorkingDir: root,
      stdin: { contents, resolveDir: root, loader: 'js' },
      bundle: true,
      minify: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      // Ignore this repo's tsconfig "paths" (source-time #platform alias).
      tsconfigRaw: '{}',
      // Optional peer deps are the consumer's cost, not ours.
      external: Object.keys(pkg.peerDependencies ?? {}),
      // Code-split so lazily `import()`ed chunks (e.g. zod schemas) are measured
      // separately: only the eagerly-loaded entry chunk counts toward the budget.
      splitting: true,
      outdir: '/tmp/tree-shaking-probe',
      logLevel: 'silent',
    });
    const entry = r.outputFiles.find((f) => /stdin\.js$/.test(f.path)) ?? r.outputFiles[0];
    const size = entry.contents.length;
    const budget = HEAVY[key] ?? DEFAULT_BUDGET;
    const ok = size <= budget;
    if (!ok) failed = true;
    rows.push({ key, size, gz: gzipSync(entry.contents).length, budget, ok });
  }
}

/**
 * The Falcon transport (issue #843) is reached only through a dynamic `import()`
 * when a job worker selects it. Bundle a consumer of the client with code
 * splitting and check that the transport stays out of the eager entry chunk and
 * that its lazy chunk stays within FALCON_BUDGET (measured ~9 KB min on
 * introduction; ~18 KB once the job-command frames carried the full JobResult /
 * retryBackOff / variables mapping, issue #1090). `jobCredits` is a Falcon frame type that only the transport sends.
 */
// 22 KB: frame mapping and link-loss settlement from the kernel (#1183) took it to 21,616 B.
const FALCON_BUDGET = 22 * 1024;
const FALCON_MARKER = 'jobCredits';
{
  const indexFile = join(root, runtimeOf(pkg.exports['.'].import));
  const r = await build({
    absWorkingDir: root,
    stdin: {
      contents: `import { createCamundaClient } from ${JSON.stringify(indexFile)}; console.log(createCamundaClient);`,
      resolveDir: root,
      loader: 'js',
    },
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    tsconfigRaw: '{}',
    external: Object.keys(pkg.peerDependencies ?? {}),
    splitting: true,
    outdir: '/tmp/tree-shaking-probe-falcon',
    metafile: true,
    logLevel: 'silent',
  });
  const entry = r.outputFiles.find((f) => /stdin\.js$/.test(f.path));
  const text = (f) => new TextDecoder().decode(f.contents);
  // The eager graph: the entry chunk plus every chunk it reaches through static
  // imports, transitively. Code splitting can move an accidentally static-imported
  // transport into a shared chunk the entry loads eagerly; checking only the entry
  // file would miss that.
  const byPath = new Map(r.outputFiles.map((f) => [f.path, f]));
  const eager = new Set();
  const stack = entry ? [entry.path] : [];
  while (stack.length > 0) {
    const p = stack.pop();
    if (eager.has(p)) continue;
    eager.add(p);
    const meta = r.metafile.outputs[relative(root, p)];
    if (!meta) {
      // Fail closed: an output the walk cannot resolve would hide its imports.
      console.log(`✗ no esbuild metafile entry for ${relative(root, p)}`);
      failed = true;
      continue;
    }
    for (const imp of meta.imports) {
      if (imp.kind === 'import-statement' && !imp.external) stack.push(join(root, imp.path));
    }
  }
  const eagerHit = [...eager].some((p) => {
    const f = byPath.get(p);
    return !f || text(f).includes(FALCON_MARKER);
  });
  if (!entry || eagerHit) {
    console.log('✗ the Falcon transport is reachable from the eager client import graph');
    failed = true;
  }
  const chunks = r.outputFiles.filter((f) => !eager.has(f.path) && text(f).includes(FALCON_MARKER));
  if (chunks.length !== 1) {
    console.log(`✗ expected exactly one lazy Falcon chunk, found ${chunks.length}`);
    failed = true;
  }
  for (const c of chunks) {
    const size = c.contents.length;
    const ok = size <= FALCON_BUDGET;
    if (!ok) failed = true;
    rows.push({
      key: '(lazy) falcon transport chunk',
      size,
      gz: gzipSync(c.contents).length,
      budget: FALCON_BUDGET,
      ok,
    });
  }
}

rows.sort((a, b) => b.size - a.size);
for (const r of rows) {
  if (report || !r.ok) {
    const mark = r.ok ? '✓' : '✗';
    console.log(
      `${mark} ${r.key.padEnd(48)} ${String(r.size).padStart(8)} B min ${String(r.gz).padStart(7)} B gz  (budget ${r.budget})`
    );
  }
}
console.log(
  failed
    ? `✗ tree-shaking budget exceeded (${rows.filter((r) => !r.ok).length}/${rows.length} exports)`
    : `✓ tree-shaking: all ${rows.length} exports within budget`
);
if (failed) process.exit(1);
