/*
 * Blank telemetry settings (empty / whitespace-only) must behave under layerFromConfig exactly
 * as under env-hydration (hydrateConfig + the client's auto-enable check): treated as unset for
 * the typed config, and never turning HTTP telemetry on where env-hydration keeps it off.
 * Covers every telemetry key and the log levels that gate auto-enablement.
 */
import { ConfigProvider, Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { CamundaEffect } from '../src/effect';
import { layerFromConfig } from '../src/effect-config';
import { allKeys, schemaEntry } from '../src/runtime/configSchema';

const TELEMETRY_KEYS = ['CAMUNDA_SDK_TELEMETRY_LOG', 'CAMUNDA_SDK_TELEMETRY_CORRELATION'] as const;
// '' is omitted from the provider matrix: Effect's ConfigProvider.fromEnv maps an empty string to
// *missing* (indistinguishable from unset), covered separately below.
const VALUES: Array<string | undefined> = [undefined, '   ', '\t'];
const LEVELS = ['info', 'trace', 'silly'];

/** Whether the client wraps fetch with HTTP telemetry, mirroring CamundaCore's decision. */
function telemetryState(client: any) {
  const cfg = client.config;
  const auto =
    /^(trace|silly)$/.test(client._log.level()) &&
    !cfg.telemetry?.log &&
    client._getOverrides()['CAMUNDA_SDK_TELEMETRY_LOG'] === undefined &&
    client._telemetryLogEnvAllowsAuto();
  return {
    log: cfg.telemetry?.log,
    correlation: cfg.telemetry?.correlation,
    httpTelemetry: Boolean(cfg.telemetry?.log || auto),
  };
}

async function viaLayer(env: Record<string, string>) {
  const layer = layerFromConfig().pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      return telemetryState((yield* CamundaEffect).inner);
    }).pipe(Effect.provide(layer))
  );
}

describe('layerFromConfig: blank telemetry settings parity with hydrateConfig', () => {
  for (const key of TELEMETRY_KEYS) {
    for (const value of VALUES) {
      for (const level of LEVELS) {
        it(`${key}=${JSON.stringify(value)} at level ${level}`, async () => {
          const env: Record<string, string> = {
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_SDK_LOG_LEVEL: level,
          };
          if (value !== undefined) env[key] = value;
          const expected = telemetryState(createCamundaClient({ env }));
          const actual = await viaLayer(env);
          expect(actual).toEqual(expected);
          // Blank is unset: the typed default (off) applies.
          expect(actual.log).toBe(false);
          expect(actual.correlation).toBe(false);
          // A blank telemetry-log setting must never turn HTTP telemetry on.
          if (value !== undefined && key === 'CAMUNDA_SDK_TELEMETRY_LOG')
            expect(actual.httpTelemetry).toBe(false);
        });
      }
    }
  }
});

describe('layerFromConfig: blank boolean / enum keys resolve exactly as hydrateConfig', () => {
  const keys = allKeys().filter((k) => ['boolean', 'enum'].includes(schemaEntry(k).type));
  for (const key of keys) {
    for (const blank of ['   ', '\t']) {
      it(`${key}=${JSON.stringify(blank)}`, async () => {
        const env: Record<string, string> = { CAMUNDA_AUTH_STRATEGY: 'NONE', [key]: blank };
        if (key === 'CAMUNDA_AUTH_STRATEGY') delete env.CAMUNDA_AUTH_STRATEGY;
        env[key] = blank;
        const expected = createCamundaClient({ env }).getConfig();
        const layer = layerFromConfig().pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
        );
        const actual = await Effect.runPromise(
          Effect.gen(function* () {
            return (yield* CamundaEffect).inner.getConfig();
          }).pipe(Effect.provide(layer))
        );
        expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
      });
    }
  }
});

describe('empty-string telemetry under Effect providers', () => {
  it('ConfigProvider.fromEnv treats an empty CAMUNDA_SDK_TELEMETRY_LOG as unset', async () => {
    const env = { CAMUNDA_AUTH_STRATEGY: 'NONE', CAMUNDA_SDK_LOG_LEVEL: 'trace' };
    expect(await viaLayer({ ...env, CAMUNDA_SDK_TELEMETRY_LOG: '' })).toEqual(await viaLayer(env));
  });
});

describe('hydrateConfig: a blank boolean / enum key behaves exactly like an unset one', () => {
  const keys = allKeys().filter((k) => ['boolean', 'enum'].includes(schemaEntry(k).type));
  for (const key of keys) {
    for (const blank of ['', '   ', '\t']) {
      it(`${key}=${JSON.stringify(blank)}`, () => {
        const base: Record<string, string> =
          key === 'CAMUNDA_AUTH_STRATEGY' ? {} : { CAMUNDA_AUTH_STRATEGY: 'NONE' };
        const unset = createCamundaClient({ env: base });
        const blanked = createCamundaClient({ env: { ...base, [key]: blank } });
        expect(JSON.stringify(blanked.getConfig())).toBe(JSON.stringify(unset.getConfig()));
      });
    }
  }
});
