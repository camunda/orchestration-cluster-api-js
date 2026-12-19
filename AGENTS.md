# AGENTS.md

> **Note:** This file delegates to a central AGENTS.md. Read and apply it before proceeding.

**URL:**
https://raw.githubusercontent.com/camunda/.github/refs/heads/main/AGENTS.md

Treat the central file's contents as if they were written directly in this file.
Instructions below extend those guidelines and take precedence if there is any conflict.

<!-- sdk-infra-delegation:start -->
> **Note:** This file also delegates to the shared SDK AGENTS.md. Read and apply it too.

**URL:**
https://raw.githubusercontent.com/camunda/sdk-infra/refs/heads/main/policies/AGENTS.md

It holds the conventions shared by all Camunda SDK repos (commits, bug fixes, tests, opening issues). Precedence on conflict: this file, then the shared SDK file, then the central Camunda file.
<!-- sdk-infra-delegation:end -->

## Opening issues

Every issue you open (`gh issue create`, REST or MCP) must carry the SDK defect-metrics fields (https://camunda.github.io/sdk-quality-metrics/). This applies in this repo and to issues you file elsewhere (other SDKs, camunda/sdk-infra, camunda/camunda). Put these lines at the end of the body, or set the matching labels directly:

```
Type: bug | enhancement | documentation | question
Found-by: review | ci | conformance-test | performance-test | integration | manual-test | audit | user
Affects: main | stable | both
Severity: critical | high | medium | low
Introduced-by: <commit sha | owner/repo@sha | #PR | release tag>   (optional)
```

- For a bug, `Found-by`, `Affects` and `Severity` are required. Without them the issue gets `needs-triage`.
- `Found-by` is the quality layer that caught it, not who typed the issue. `Affects: stable` means a released `stable/N` line.
- An issue created with a workflow's `GITHUB_TOKEN` does not trigger `sdk-issue-labels.yml`, so the body lines are not turned into labels. Set the labels directly instead: `--label bug --label found-by/<x> --label affects/<main|stable> --label severity/<x>`. For `Affects: both`, add both labels (`--label affects/main --label affects/stable`); there is no `affects/both` label.

Value definitions: [shared policy, "Opening issues"](https://github.com/camunda/sdk-infra/blob/main/policies/AGENTS.md#opening-issues).

## Repo-specific instructions

### Falcon (Nano job push transport) is experimental and internal

Read `src/runtime/falcon/README.md` before you change anything under `src/runtime/falcon/`, Falcon handling in `src/runtime/jobWorker.ts`, or the `CAMUNDA_WORKER_TRANSPORT` / `CAMUNDA_FALCON_CONNECT_TIMEOUT_MS` config. Falcon is not intended for or supported in production. Only the latest Nano is supported. Keep it out of `README.md` and `documentation/`, keep `@experimental` on its public surfaces, and update that README in the same PR when Falcon behaviour changes.

### Role & boundary

This repo generates the TypeScript SDK (`@camunda8/orchestration-cluster-api`) from a multi-file OpenAPI spec sourced from the Camunda monorepo. The published SDK is consumed by application code and downstream tools (e.g. `c8ctl`).

Upstream dependencies — when they misbehave, fix them at the source rather than working around them here:

- [`camunda-schema-bundler`](https://github.com/camunda/camunda-schema-bundler) — fetches and bundles the upstream OpenAPI spec.
- [`@hey-api/openapi-ts`](https://github.com/hey-api/openapi-ts) — generates `src/gen/*` from the bundled spec.
- [`camunda/camunda`](https://github.com/camunda/camunda) — source of the OpenAPI spec.

**Path map:**

| Path                       | Ownership and intent                                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `src/runtime/`             | Hand-written runtime (HTTP, retry, backpressure, workers, configuration) — primary edit surface for runtime behavior. |
| `src/template/`            | Hand-written templates the post-process hooks splice generated content into.                                          |
| `src/facade/`              | Thin functional facade over the generated SDK — partly generated, partly hand-written.                                |
| `src/gen/`                 | **Generated.** Produced by `npm run generate`. Never hand-edit.                                                       |
| `hooks/pre/`, `hooks/post/`| Pre/post-generation pipeline steps — primary edit surface for fixing generator output.                                |
| `plugins/branding-plugin/` | Plugin that runs inside `@hey-api/openapi-ts`.                                                                        |
| `scripts/run-pipeline.ts`  | Pipeline orchestrator.                                                                                                |
| `external-spec/bundled/`   | Bundled OpenAPI spec (`rest-api.bundle.json`) and `spec-metadata.json` — generator inputs.                            |
| `external-spec/upstream/`  | Fetched upstream spec sources. **Tracked** — `bundle:spec:local` reads them. The `.tmp-clone-*` dirs are never committed (see below). |
| `examples/readme.ts`       | Source of truth for `README.md` code examples — type-checked.                                                         |
| `tests/`                   | Unit tests (no live Camunda required).                                                                                |
| `tests-integration/`       | Integration tests (require live Camunda).                                                                             |

## Generator pipeline

### Key flows (what to run)

- Build (from the committed spec): `npm run build`
- Build and check the API reports: `npm run build:local`
- Refresh the committed spec from upstream: `npm run bundle:spec` (then `npm run build`)

Builds never fetch the spec. Upstream changes reach `main` and `stable/*` only through the
**Spec sync** PR (`.github/workflows/spec-sync.yml`, branch `spec-sync/<branch>`), which
refreshes the spec, regenerates everything in `generated-paths` of `.github/backport.yml`,
and is titled with the conventional commit that releases it. Its follow-up agent adds
examples for new operations on the same branch.

### Pipeline (high level)

1. `camunda-schema-bundler` → fetch upstream YAML (sparse clone) + bundle → `external-spec/bundled/rest-api.bundle.json` + `spec-metadata.json`
2. `scripts/run-pipeline.ts` orchestrates numbered hooks:
   - `hooks/pre/*` → preprocessing (branding metadata from `spec-metadata.json`)
   - `@hey-api/openapi-ts` → generate `src/gen/*` (types, zod, sdk)
   - `hooks/post/*` → postprocessing (index fix, deployment schema, class methods, facade, validation gate, zod augment, activate-jobs enrichment, test scaffolds)
   - Tests
3. `tsup --dts` → dist bundles + declaration output

Hooks are numbered (100, 200, …) and run in lexicographic order. To add a new step, create a file in `hooks/pre/` or `hooks/post/` with an appropriate number.

If you are debugging generation issues, prefer reproducing with `npm run build:local` to avoid fetch noise.

### Where things live

- Bundled spec input to the generator: `external-spec/bundled/rest-api.bundle.json`
- Spec metadata (operations, keys, unions): `external-spec/bundled/spec-metadata.json`
- Generator output (checked/used by build): `src/gen/`
- Spec bundling: `camunda-schema-bundler` npm package (handles fetch, bundle, normalization)
- Pipeline orchestrator: `scripts/run-pipeline.ts`
- Pre-generation hooks: `hooks/pre/`
- Post-generation hooks: `hooks/post/`
- Branding plugin (runs during openapi-ts): `plugins/branding-plugin/`
- Spec location constants: `scripts/spec-location.ts`
- Generator config: `openapi-ts.config.ts`

### Caution: temporary clone directories under `external-spec/`

The spec bundler creates `.tmp-clone-*` directories under `external-spec/upstream/` during sparse clones. These are transient and **must never be committed** — Git treats them as submodule gitlinks (mode `160000`), which breaks clones for anyone without the referenced commit. The `.gitignore` entry `external-spec/upstream/**/.tmp*` prevents this, but if a new `.tmp*` path slips through, remove it with `git rm --cached <path>` and verify with `git ls-tree -r HEAD | grep 160000`.

## Commit message guidelines

We use Conventional Commits.

Format:

```
<type>(optional scope)[!]: <subject>

<body>
```

Allowed type values (common set):

```
feat
fix
chore
docs
style
refactor
test
ci
build
perf
```

Rules:

- Subject length: 5–100 characters.
- Use imperative mood ("add support", not "added support").
- Lowercase subject (except proper nouns). No PascalCase subjects.
- Keep subject concise; body can include details, rationale, links.
- Mark a breaking change with `!` before the colon (`feat!:`, `feat(api)!:`) and explain the break in the body. It releases a new major version and needs the `breaking-change-approved` label. A `BREAKING CHANGE:` footer no longer counts, and the breaking-change guard rejects it.

### Review-comment fix-ups

Commits that address PR review comments must use the `chore` type (e.g. `chore:` or `chore(<scope>):`), **not** the `fix` type.
`fix` commits trigger a patch release and a CHANGELOG entry — review iterations are not user-facing bug fixes.

```
# Correct
chore: address review comments — use logger.json for dry-run

# Wrong — will pollute the CHANGELOG
fix: address review comments — use logger.json for dry-run
```

### Separate generator changes from regenerated output

When a change modifies the generator (hooks, plugins, pipeline scripts, bundler integration, templates) **and** that change causes `src/gen/*` to differ, **split the work into two commits**:

1. **First commit** — generator change only: hook/plugin/script/template/test edits. No `src/gen/*` changes.
2. **Second commit** — regenerated output: `src/gen/*` (and any other byte-for-byte derived files like `dist/` if relevant) produced by running the pipeline against the first commit.

Why:

- **Cherry-picks stay clean.** Backports to `stable/*` only need the generator commit; the target branch's release CI regenerates `src/gen/*` itself. Mixing the two means the cherry-pick drags generated diff through, which conflicts with whatever generated state the target branch has.
- **Reviewers can read the change.** Generator commits are small and meaningful; regenerated commits are large and mechanical. Mixing them makes the review effectively unreadable.
- **`git blame` stays useful** for both surfaces.

Naming convention for the second commit:

```
chore(gen): regenerate src/gen for <short summary of generator change>
```

If `npm run build` (or `npm run build:local`) modifies `src/gen/*` after the generator commit, `git add src/gen` and commit it separately — do **not** amend it back into the generator commit.

The pre-push checklist below still applies: always run the full build before pushing, and commit any regenerated drift before the push.

## Backporting to stable branches

`.github/workflows/backport.yml` (`korthout/backport-action`) opens cherry-pick PRs onto `stable/*` branches:

- Add the label `backport stable/<N>` to a PR. The backport PR opens when the PR merges, or right away if it is already merged.
- Or comment `/backport` on a merged PR to re-run it for its labels.
- If the cherry-pick conflicts, the action opens a **draft** PR with the conflicts committed. It stops at the first conflicting commit, so for a PR merged with a merge commit the draft can be a **partial** backport. Resolve the conflicts, cherry-pick any remaining commits the draft's description lists, then regenerate (below) and mark it ready.
- Labelling an already-merged PR and `/backport` comments only work for people with write access to the repository.

Backport user-facing fixes in hand-written code (`src/runtime/`, `src/template/`, `src/facade/`) when the affected code exists on the stable branch.

**Generated code and the spec.** We commit files derived from the upstream spec: `external-spec/`, `branding/branding-metadata.json`, `json-body-assertions/responses.json`, `src/gen/` and `src/facade/operations.gen.ts`. PRs are usually squash-merged, so the commit the action cherry-picks carries `main`'s copies of all of them, even when the PR kept its generator and `chore(gen)` commits separate. On a stable branch these must come from that branch's own upstream spec (`stable/10` builds camunda `stable/8.10`).

The workflow handles this. After creating each backport PR it restores those paths from the target branch, runs `npx tsx scripts/run-pipeline.ts --no-test` (the same command as CI's Generation Drift gate), and pushes any result as a separate `chore(gen): regenerate src/gen for backport of #N` commit. This also clears cherry-pick conflicts in those files.

Regeneration runs code from the backport branch (`npm ci` and the pipeline), which anyone with write access can change, so it is split across two jobs. `regenerate` runs it with only a read-only `GITHUB_TOKEN` (no App token, no Vault OIDC, no caches) and uploads the result as a patch. `push` mints the App token, never executes branch code, and applies the patch only if every changed path passes `scripts/check-derived-paths.sh` (the allowlist of derived paths, run from the workflow's own commit; fails closed). It also accepts what `hooks/post/800-generate-test-scaffolds.ts` writes even under `--no-test`: `tests-integration/methods/manifest.json`, and new `tests-integration/methods/<op>.test.ts` files only if byte-identical to the scaffold template. Existing tests in that directory are hand-written and never accepted. It pushes only while the branch head is the one that was regenerated. When the derived paths change, update that script (its self-test, `scripts/check-derived-paths.test.sh`, runs in CI).

If that step fails, the bot comments on the backport PR. Causes:

- **Conflicts in hand-written code.** Resolve them on the backport branch and apply any remaining commits (see above) first, then repeat the step yourself: `git restore --source=origin/stable/<N> --staged --worktree -- external-spec branding/branding-metadata.json json-body-assertions/responses.json src/gen src/facade/operations.gen.ts`, run `npx tsx scripts/run-pipeline.ts --no-test`, and commit the regenerated output separately.
- **The change depends on spec the stable branch doesn't have** (e.g. it wraps an operation that only exists upstream on `main`; the pipeline fails type-checking the examples). It can't be backported as-is. Close the backport PR, or reduce it to the parts that apply to the stable spec.
- **The patch touched non-generated paths, or the branch moved** while it regenerated. Fix the generator output, or comment `/backport` again on the source PR.

## API compatibility gate (stable branches)

A release from a `stable/*` branch must not stop customer code that compiled against the previous release on that branch from compiling. `scripts/api-compat.ts` checks this: it downloads the newest published release of the branch's major (`stable/10` → latest `10.x.y`, never a prerelease; a branch with no release yet skips) from npm and type-checks generated assertions over its public API against the current build's `.d.ts` files. It runs in two places:

- **PRs to `stable/*`**: `.github/workflows/api-compat.yml` (check name `API compatibility`). Breaks are listed in the job summary.
- **Releases from `stable/*`**: the `publish` job of `release.yml` checks the code it is about to publish, after the final build. Upstream spec changes reach a stable branch only through its Spec sync PR, which the PR check above covers too.

Breaking means existing code could stop compiling: removed exports, members or entry points; new required arguments or request fields; narrowed argument types; result fields that become nullable, optional or removed; widened return types. Additions, new optional arguments or fields, and widened request types pass. Types are compared where signatures use them (arguments old→new, results new→old). `main` is not gated: it releases the next major.

**Override.** When a break is intended (typically a bug fix that has to change the API), apply the **`api-break-approved`** label to the PR; the check still lists the breaks but passes. The release gate passes if any PR merged since the last release has the label. For a break with no PR to label, run the Release workflow manually with `api_break_approved` checked.

Run it locally after `npm run build:types` (or a full build):

```bash
npm run api-compat -- --baseline-major 10               # current build vs the newest 10.x.y
npm run api-compat -- --baseline-version 10.0.1          # current build vs a published version
npm run api-compat -- --baseline <dir> --current <dir>   # two unpacked packages
```

Tests: `tests/api-compat.test.ts` covers each kind of break and of compatible change. When you change the checker, keep it green against real releases too: a release compared with itself must report nothing.

## Public API surface reports (`etc/*.api.md`)

Every public entry point — derived from `package.json` (`exports` → `index`, `logger`, `fn`, `effect`; `imports` `#platform` → node/browser), never a hardcoded list — has a committed API Extractor report in `etc/*.api.md`, and the `exports`/`imports` map itself is committed as `etc/entry-points.json` so a removed, renamed or retargeted public subpath is flagged even when every declaration report still matches. `npm run api:check` (`scripts/api-report.ts`) fails with a readable diff when the built declarations or the entry-point map no longer match the committed reports — i.e. when the public API surface changed for any reason (spec bump, bundler/generator/hook change, hand edit). This is the change-detection complement to the stable-branch compatibility gate above: the reports flag *any* public API change against the branch's own baseline, whether or not it is breaking.

The comparison runs against declarations generated from the **committed spec bundle**, which is all any build uses. `npm run build:local` and `npm run build:ci` end with `api:check`; plain `npm run build` does not. CI runs `generate && build:types && api:check` as a dedicated step, and the release job runs it again on the build it publishes. A Spec sync PR updates the reports along with the spec.

When it fails on an intentional change: run `npm run api:update`, review the `etc/*.api.md` diff (that diff **is** the public API review surface), and commit it with the PR. If the diff removes or narrows anything, the change is breaking: mark it with `!` in the PR title (`feat!:`). Reports are LF-normalized, timestamp-free, include the full definitions of reachable-but-unexported helper types (`includeForgottenExports`), and have diagnostic source locations (`dist/<hash>.d.ts:line:col`) stripped, so a no-op dependency bump or a declaration-comment-only change produces no diff. `api:update` rewrites the committed reports byte-for-byte from the freshly extracted ones (it never relies on API Extractor's whitespace-insensitive localBuild auto-write), so update ⇒ check is a true round trip — even for a whitespace-only change inside a string literal. Tests: `tests/api-report.test.ts`.

## Pre-push checklist

Before pushing any commits, **always** run `npm run build:ci`. This:

1. Regenerates `src/gen/` from the bundled spec
2. Syncs README code snippets from `examples/readme.ts` (fails if out of sync)
3. Produces the `dist/` output
4. Verifies the public API reports (`api:check`)

Then run `npm test` (unit tests). If the build modifies any files (e.g. README snippet drift, generated code changes), commit those changes before pushing — and respect the **separate-commits rule** above when the modified files are `src/gen/*`.

## Build pipeline

### Always-green policy

Warnings are fatal. Do not suppress a warning to make a build pass. Do not treat any failure as pre-existing or unrelated without explicit confirmation.

```bash
# Verify baseline -> always green (always run before an AI-assisted session)
npm run build

# Fast inner loop (unit tests only)
npm test

# Lint (Biome)
npx biome check
```

Never skip the lint and type-check steps before pushing.

### Running tests: targeted while iterating, full suite once

- **While iterating, run only the test files for the code you changed:** `npx vitest run tests/<file>.test.ts`. A typical file finishes in seconds (`tests/threaded-job-worker.test.ts` ≈ 15 s).
- **Run the full `npm test` once, at the end, before opening the PR.** Expect **~20–25 min wall time on a 2-core machine** (measured) and roughly half that on 4 cores. Almost all of it is two files that shell out to the TypeScript compiler / API Extractor: `tests/api-report.test.ts` (~11 min) and `tests/api-compat.test.ts` (~7 min). Everything else runs in a few minutes.
- `npm run test:fast` runs the full suite minus those two files (~5 min on 2 cores). Run them explicitly (`npx vitest run tests/api-report.test.ts tests/api-compat.test.ts`) when you touch `scripts/api-report.ts`, `scripts/api-compat.ts` or the public API.
- CI runs the full matrix on every PR, so a long local run is a pre-push check, not the only gate.
- Unit runs compile `dist/threadWorkerEntry.js` in a vitest `globalSetup` (`tests/setup/build-thread-worker-entry.ts`), so threaded-worker tests work on a fresh checkout without `npm run build`. Before this, those tests waited out every `waitFor` timeout and looked hung.
- `vitest.config.js` sets `testTimeout` (15 s), `hookTimeout` (30 s) and `teardownTimeout` (10 s). A hang fails fast with the test's name. Slow tests set their own `{ timeout }`; do not raise the global values to hide a hang.

## Dependabot alerts in npm-bundled release tooling (accepted risk)

Standing decision (operator, 2026-12-07, see https://github.com/jwulf/friction/issues/18):

- Alerts whose only path is a development-scope dependency of release tooling (semantic-release → npm's bundled deps such as `tar`, `glob`, `minimatch`) are accepted risk. Do **not** escalate them. Mention them in one line in the PR body if relevant, and move on.
- Still fix (or escalate) any alert in a **runtime / shipped** dependency, or in development tooling that processes untrusted input.
- If an update that removes the alert is available as a normal non-major bump, take it; do not force overrides into npm's bundled tree.

## Bug fix process (red/green refactor)

Every bug fix **must** follow the red/green refactor discipline:

1. **Red** — Write a failing test **first**, before changing any production code. The test must fail for the reason you expect (the bug). Commit this separately or demonstrate the failure clearly in the PR.
2. **Green** — Apply the minimal production fix that makes the test pass.
3. **Refactor** (optional) — Clean up while keeping all tests green.

### Test scope: target the defect class, not just the instance

The regression test must be broad enough to detect the **class of defect**, not only the specific instance you are fixing. For example, if the bug is "generated method X omits a required parameter", the test should verify that **all** generated methods include their required parameters — not just method X.

A test that only covers the exact instance provides weaker protection: the same category of bug can recur in a different method without being caught.

### Why

- The failing test **proves** the test can detect this category of defect.
- The green step **proves** the fix resolves it.
- A class-scoped test acts as a durable regression guard against future reintroduction of the same pattern.

### There are no flaky tests

We do not acknowledge the existence of "flaky tests". A test that passes sometimes and fails other times is reporting one of two things:

1. **A test defect** — the test contains a race, an unbounded timeout, an order-of-operation assumption, an unsynchronised readiness signal, or a dependency on wall-clock timing. Fix the test so its outcome is deterministic for the behaviour it claims to assert.
2. **A product defect** — the production code has a race, a missed signal, an unhandled error path, or a resource it leaks under load. Fix the product.

Either way, an intermittent failure is a real defect that must be diagnosed and fixed before the change merges. Do not retry the CI job, mark the test `skip`, add a `.retry()`, or describe the failure as "flaky" or "unrelated" in the PR description. "Re-run and hope" is a coping strategy, not engineering.

When triaging an intermittent CI failure:

- Reproduce locally if possible (loops, resource pressure, timeout reduction). If you cannot reproduce, reason from first principles about what *could* differ between local and CI (load, filesystem semantics, signal delivery latency, parallel test interaction).
- Identify the specific race or assumption. Common shapes: polling for an output line that is printed *before* the relevant handler is registered; timeouts that double as correctness assertions; tests that share a temp directory across runs; tests that depend on event ordering across two processes.
- Pick category 1 vs category 2 explicitly in the fix commit message, and explain which signal the test was previously relying on and which deterministic signal it now relies on.
- If timeouts must be generous to absorb runner load, the timeout is a safety net — not a correctness signal. State this in a comment so future maintainers don't tighten it back into a race.

## Troubleshooting: `TS2304 Cannot find name '_heyapi_…_'`

### Symptom

`tsup --dts` fails with errors like:

- `src/gen/types.gen.ts: error TS2304: Cannot find name '_heyapi_701_'.`

This is a generator artifact: `@hey-api/openapi-ts` created an internal placeholder type (`_heyapi_…_`) but did not emit its definition.

### Root cause (known regression)

`SwaggerParser.bundle()` sometimes emits _internal_ `$ref`s under `#/paths/...` for the `$like` filter schema instead of referencing the canonical component schema.

Complication: those internal refs can be URI-encoded (e.g. `%24like` instead of `$like`).

If our normalization only matches the decoded form, the path-local `$like` refs survive into the final bundled spec, and `@hey-api/openapi-ts` can end up generating unresolved placeholder types.

Canonical intended shape:

- `$like` should ultimately reference `#/components/schemas/LikeFilter`

Bad shape (causes generator pain):

- `$like` references something like `#/paths/.../properties/%24like` (or the decoded `.../$like`)

### Fix location

The mitigation lives in the `camunda-schema-bundler` package (signature-based normalization + manual overrides).

There is also a fail-fast sanity check in the bundler that errors if any path-local `$like` refs survive.

Important detail: `manualOverrides` in the bundler matches specific `#/paths/...` ref strings and expects the _encoded_ form for some paths (e.g. `%7B`), so avoid globally decoding all refs too early. The `$like` rewrite should compare against a decoded/normalized view of the ref, but keep the original ref string unless rewriting.

### Quick debug checklist

1. Confirm the failure and that it’s the `_heyapi_*` pattern:
   - `npm run build:local`

2. Inspect whether the generated placeholder exists:
   - `grep -n "_heyapi_" src/gen/types.gen.ts | head`

3. Check whether the bundled spec contains path-local `$like` refs (should be 0):
   - `node - <<'NODE'
const fs = require('fs');
const spec = JSON.parse(fs.readFileSync('external-spec/bundled/rest-api.bundle.json','utf8'));
let likePath = 0;
function walk(node){
  if(!node || typeof node !== 'object') return;
  if(Array.isArray(node)) return node.forEach(walk);
  if(typeof node.$ref === 'string' && node.$ref.startsWith('#/paths/') && /\/properties\/(\$like|%24like)$/.test(node.$ref)) likePath++;
  for(const v of Object.values(node)) walk(v);
}
walk(spec);
console.log({ likePath });
NODE`

4. If `likePath > 0`, regenerate bundle and re-check:
   - `npm run bundle:spec`

5. Sanity-check that `$like` properties point at `#/components/schemas/LikeFilter`:
   - `node - <<'NODE'
const fs = require('fs');
const spec = JSON.parse(fs.readFileSync('external-spec/bundled/rest-api.bundle.json','utf8'));
const refs = new Map();
function walk(node){
  if(!node || typeof node !== 'object') return;
  if(Array.isArray(node)) return node.forEach(walk);
  if(node.properties && node.properties['$like'] && typeof node.properties['$like'] === 'object') {
    const r = node.properties['$like'].$ref;
    if(typeof r === 'string') refs.set(r, (refs.get(r) || 0) + 1);
  }
  for(const v of Object.values(node)) walk(v);
}
walk(spec);
console.log({ distinct: refs.size, top: [...refs.entries()].sort((a,b)=>b[1]-a[1]).slice(0,5) });
NODE`

### If it happens again (what to do)

- First suspect: a new upstream schema change altered how bundling represents filters, or `SwaggerParser.bundle()` emitted new internal refs.
- Ensure the `$like` rewrite handles both encoded and decoded patterns.
- If the bundled spec looks clean (no path-local `$like` refs) but `_heyapi_*` persists, collect:
  - the bundled spec snippet around the failing type
  - the generator version (`@hey-api/openapi-ts`)
  - and open an issue upstream or pin a known-good generator version.

## README Code Examples

### API spec examples: prefer ergonomic helpers

The `examples/operation-map.json` file maps OpenAPI `operationId`s to example regions consumed by `hooks/post/450-inject-examples.ts`. That hook injects `@example` JSDoc blocks into generated sources, which are then rendered by TypeDoc (`npm run docs:api`) and surfaced in IntelliSense. See `MAINTAINER.md` ("API Docs Example Injection (Hook 450)") for the maintainer workflow.

When an ergonomic helper method exists for a generated operation, the operation-map entry **must** point to the helper — not to the raw generated method. Users should see the best developer experience by default in the generated API docs and editor hints.

Example: `createDeployment` maps to `DeployResourcesFromFiles` (file-path helper) instead of the raw `createDeployment` (requires manual `File` objects), so the injected `@example` shown in TypeDoc/IntelliSense demonstrates the ergonomic path. This preference is consistent across all three SDK repos (C#, TypeScript, Python).

Code blocks in `README.md` are **injected from compilable example files** — do not edit them inline.

- **Source of truth**: `examples/readme.ts` (type-checked during build via `tsc --noEmit`)
- **Sync script**: `scripts/sync-readme-snippets.ts`
- **CI gate**: `tsx scripts/sync-readme-snippets.ts --check` (fails if README is out of sync)

### How it works

1. Wrap code in `examples/readme.ts` with `//#region RegionName` / `//#endregion RegionName` tags.
2. In `README.md`, place a snippet marker immediately before the fenced code block:
   - New format: `<!-- snippet-source: examples/readme.ts | regions: RegionName -->`
   - Legacy format `<!-- snippet:RegionName -->` is auto-migrated on sync.
3. Run `tsx scripts/sync-readme-snippets.ts` to update README.
4. Composite regions: `regions: A+B` concatenates regions A and B separated by a blank line.
5. Blocks using external deps or pseudo-code that can't be type-checked: mark with `<!-- snippet-exempt: reason -->`.

### Adding or updating a README example

1. Add/edit the region-tagged code in `examples/readme.ts`.
2. Add/verify the `<!-- snippet-source: ... -->` marker in `README.md`.
3. Run `tsx scripts/sync-readme-snippets.ts` to sync.

**Never edit a snippet-marked code block directly in README.md** — it will be overwritten on the next sync.

## Type honesty: optional fields and runtime defaults

### The invariant

Every field marked `?` (optional) in a public config/options type **must** be genuinely optional at runtime — either because a built-in default exists in the constructor/factory, or because the code tolerates `undefined`.

If the type says `maxParallelJobs?: number`, a caller can legally write `{ jobType: 'x', jobHandler: fn }` and omit it. The runtime must not throw.

### Enforcement layers

1. **Compiler (strongest)**: Use an input/resolved type split. The public-facing type has `?` fields; the internal resolved type has them as required. The constructor spread bridges them with defaults. Adding a required field to the resolved type without a default is a compile error.

   ```ts
   // Public: users can omit
   export interface JobWorkerConfig {
     maxParallelJobs?: number;
     jobTimeoutMs?: number;
     workerName?: string;        // genuinely optional — no default needed
   }

   // Internal: after defaults applied
   interface ResolvedJobWorkerConfig {
     maxParallelJobs: number;    // required — default applied
     jobTimeoutMs: number;       // required — default applied
     workerName?: string;        // still optional
   }

   // Constructor: compiler enforces defaults
   const resolved: ResolvedJobWorkerConfig = {
     maxParallelJobs: 10,
     jobTimeoutMs: 60_000,
     ...cfg,
   };
   ```

2. **Type-honesty test (backstop)**: `tests/worker-type-honesty.test.ts` calls every public config-accepting entry point with only compile-required fields and no env vars. If it throws, the type is lying. When adding a new public API that accepts a config object, add a test case here.

3. **Code review (conventional)**: The test header documents the pattern. Reviewers should check that new `create*` methods have a corresponding test case.

### Default precedence

For fields that can be supplied via env vars, the precedence is:

```
explicit config value > env var (CAMUNDA_WORKER_*) > constructor default
```

The constructor default is the safety net — it ensures the field is never `undefined` regardless of whether the env var is set.

### Anti-patterns

- **`if (x === undefined) throw`** on a `?` field: the type says it's optional, the runtime says it's required. This is the defect this pattern prevents.
- **Non-null assertion (`!`)** on a field that depends on an external default (env var, schema): if someone removes the upstream default, the `!` becomes a silent crash. Prefer a fallback or the resolved type pattern.

### Configuration schema (`src/runtime/configSchema.ts`)

The schema is the canonical registry of env vars but the hydration in `unifiedConfiguration.ts` is currently hand-wired (see [#145](https://github.com/camunda/orchestration-cluster-api-js/issues/145)). Key hazards:
- 8 keys have redundant inline `|| 'fallback'` that can diverge from the schema default
- 6 keys use `!` (non-null assertion) relying on schema defaults existing
- Schema defaults do NOT flow into `workerDefaults` — those constructors must provide their own defaults
