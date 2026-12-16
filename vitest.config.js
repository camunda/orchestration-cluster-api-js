import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const isIntegrationRun = process.env.CAMUNDA_SDK_INTEGRATION === '1';

export default defineConfig(() => {
  return {
    resolve: {
      // Source-time resolution of the #platform subpath import (package.json "imports"
      // points at dist/, which does not exist when unit tests run).
      alias: {
        '#platform': fileURLToPath(new URL('./src/runtime/platform/node.ts', import.meta.url)),
      },
    },
    test: {
      globals: true,
      // Integration tests share a live Camunda instance, so they must run
      // sequentially. Unit runs have no shared external state — let vitest
      // parallelize across files (default) for a large wall-time win.
      //
      // Only set `fileParallelism` for integration runs. Setting it to
      // `undefined` for unit runs would still add the key to the config, which
      // vitest may treat as an explicit override and suppress the default
      // parallel behavior — so omit the key entirely instead.
      ...(isIntegrationRun ? { fileParallelism: false } : {}),
      // Only run cleanup (or environment provisioning) for integration runs.
      // As with `fileParallelism`, omit these keys entirely for unit runs
      // rather than setting them to `undefined`, so vitest never sees an
      // explicit override.
      ...(isIntegrationRun
        ? {
            setupFiles: './tests-integration/setup/cleanup.ts',
            globalSetup: './tests-integration/setup/global-setup.ts',
          }
        : {
            // Unit runs: compile dist/threadWorkerEntry.js so threaded-worker
            // tests never wait out their timeouts on a fresh checkout (#1016).
            globalSetup: './tests/setup/build-thread-worker-entry.ts',
          }),
      // Fail a hung test or hook fast, with its name, instead of stalling the
      // run (#1016). These are safety nets for runner load, not correctness
      // signals: slow tests (api-report, api-compat) set their own per-test
      // timeout. Do not tighten them into a race.
      testTimeout: 15_000,
      hookTimeout: 30_000,
      teardownTimeout: 10_000,
      // Integration tests disable cross-file parallelism (via `fileParallelism`
      // above) so that shared resources (e.g., the Camunda Platform instance)
      // are not hit by concurrent test files.
    },
  };
});
