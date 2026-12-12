// PROTOTYPE — Effect `Config` integration for the Camunda client.
//
// `layer(options?)` (see `effect.ts`) takes a plain options object and lets the SDK
// hydrate the rest from `process.env`. That works, but it puts configuration outside
// Effect: a missing required value throws at construction instead of surfacing in a
// typed error channel, secrets are plain strings, and a test that wants different
// configuration has to mutate `process.env`.
//
// This module sources the same configuration from Effect's `ConfigProvider` instead:
//
//   - missing/invalid values fail with Effect's config error, in the error channel;
//   - `secret: true` keys are read as `Redacted` and unwrapped exactly once, at the
//     point they are handed to the client;
//   - tests inject values with `ConfigProvider.fromEnv({ env: { ... } })` — no global
//     mutation, no cross-test leakage.
//
// Every entry is derived from `SCHEMA` (`runtime/configSchema.ts`) at runtime rather
// than restated here, so the Effect surface cannot drift from the canonical registry:
// add a key to `SCHEMA` and it is configurable through `Config` with no edit here.
//
// `effect` stays an OPTIONAL peer: this module is only reachable from the `./effect`
// subpath, and the `.` entry's runtime graph is asserted Effect-free by
// `tests/dist-usage.smoke.mjs`.

import { Config, ConfigProvider, Effect, Layer, Option, Redacted } from 'effect';
import {
  buildEffectClient,
  CamundaEffect,
  type CamundaEffectClient,
  type CamundaEffectOptions,
} from './effect';
import {
  aliases,
  allKeys,
  defaultValue,
  type EnvOverrides,
  type EnvVarKey,
  type EnvVarValue,
  isSecret,
  requiredWhen,
  type SecretEnvVarKey as SecretKey,
  schemaEntry,
} from './runtime/configSchema';
import { Secret } from './runtime/secret';
import { CamundaConfigurationError } from './runtime/unifiedConfiguration';

/** Options accepted alongside `Config`-sourced configuration. */
export type CamundaConfigLayerOptions = Omit<CamundaEffectOptions, 'config' | 'env'>;

/**
 * The configuration {@link camundaConfig} resolves: every SCHEMA key mapped to its declared
 * value type, EXCEPT `secret: true` keys, which remain `Redacted<string>` (never a bare
 * string) so they cannot be logged or serialised by accident on the way to the client.
 */
export type CamundaConfig = Partial<{
  [K in EnvVarKey]: K extends SecretKey ? Redacted.Redacted<string> : EnvVarValue<K>;
}>;

// --- SCHEMA -> Config -----------------------------------------------------------

type SchemaEntry = {
  type: 'string' | 'boolean' | 'int' | 'signedInt' | 'enum';
  choices?: readonly string[];
  default?: unknown;
};

/**
 * Legacy env vars the SDK's own hydration (`runtime/unifiedConfiguration.ts`) promotes
 * onto a canonical key OUTSIDE the schema's `aliases` metadata. Without mirroring them
 * here the canonical key's default would mask the legacy value — setting only the legacy
 * name would be silently ignored, diverging from the Promise-side hydration.
 */
const EXTRA_ALIASES: Partial<Record<EnvVarKey, readonly string[]>> = {
  CAMUNDA_SUPPORT_LOG_ENABLED: ['CAMUNDA_SUPPORT_LOGGER'],
};

/** Every legacy fallback name for a key: schema-declared aliases plus {@link EXTRA_ALIASES}. */
function allAliases(key: EnvVarKey): readonly string[] {
  return [...aliases(key), ...(EXTRA_ALIASES[key] ?? [])];
}

/** Unsigned integers hydrateConfig accepts (`parseInteger`'s `/^[0-9]+$/`). */
const UNSIGNED_INT = /^[0-9]+$/;
/** Signed integers hydrateConfig accepts (`parseSignedInteger`'s `/^-?[0-9]+$/`). */
const SIGNED_INT = /^-?[0-9]+$/;
/** Boolean spellings hydrateConfig's `parseBoolean` accepts (case-insensitive, trimmed). */
const BOOLEAN_TRUE = /* @__PURE__ */ new Set(['true', 'yes', '1', 'on']);
const BOOLEAN_FALSE = /* @__PURE__ */ new Set(['false', 'no', '0', 'off']);

/** A typed `Config.ConfigError` for a present-but-malformed value, in the error channel. */
function invalidValue(message: string): Config.ConfigError {
  return new Config.ConfigError(new ConfigProvider.SourceError({ message }));
}

/**
 * Coerce an already-trimmed, non-empty raw string to `key`'s declared type, matching the
 * parsing `hydrateConfig()` performs (`runtime/unifiedConfiguration.ts`):
 *
 *   - booleans accept `true/yes/1/on` and `false/no/0/off`, case-insensitively;
 *   - `int` is unsigned (`/^[0-9]+$/`); `signedInt` may be negative (`/^-?[0-9]+$/`);
 *   - enums match case-insensitively and canonicalise to the SCHEMA-declared choice.
 *
 * A malformed value fails with a typed `Config.ConfigError` rather than being deferred to a
 * runtime throw inside the client. Secrets never reach here — they stay `Redacted`.
 */
function coerceValue(key: EnvVarKey, raw: string): Effect.Effect<unknown, Config.ConfigError> {
  const entry = schemaEntry(key) as SchemaEntry;
  switch (entry.type) {
    case 'boolean': {
      const v = raw.toLowerCase();
      if (BOOLEAN_TRUE.has(v)) return Effect.succeed(true);
      if (BOOLEAN_FALSE.has(v)) return Effect.succeed(false);
      return Effect.fail(
        invalidValue(
          `Invalid boolean value '${raw}' for ${key}. Expected one of true,false,yes,no,1,0,on,off.`
        )
      );
    }
    case 'int':
      return UNSIGNED_INT.test(raw)
        ? Effect.succeed(Number.parseInt(raw, 10))
        : Effect.fail(
            invalidValue(
              `Invalid integer '${raw}' for ${key}. Only unsigned base-10 integers allowed.`
            )
          );
    case 'signedInt':
      return SIGNED_INT.test(raw)
        ? Effect.succeed(Number.parseInt(raw, 10))
        : Effect.fail(
            invalidValue(
              `Invalid integer '${raw}' for ${key}. Only base-10 integers (optionally negative) allowed.`
            )
          );
    case 'enum': {
      const choices = entry.choices ?? [];
      const match = choices.find((c) => c.toLowerCase() === raw.toLowerCase());
      return match !== undefined
        ? Effect.succeed(match)
        : Effect.fail(
            invalidValue(
              `Invalid value '${raw}' for ${key} (expected one of ${choices.join('|')}).`
            )
          );
    }
    default:
      return Effect.succeed(raw);
  }
}

/**
 * Read the first *present* value for `key`, consulting its canonical name then each legacy
 * alias in precedence order.
 *
 * Every name is read as a raw string (a secret via `Config.Redacted`, so its plain value is
 * never *returned* as a plain string — it is unwrapped only transiently to trim, then re-wrapped
 * in a `Redacted` before it leaves this function), then normalised the way `hydrateConfig()` does:
 * surrounding whitespace is trimmed and an empty/whitespace-only value is treated as *unset*
 * (a blank canonical name yields the SCHEMA default; a blank alias is skipped). Semantics match the
 * SDK's own hydration (`runtime/unifiedConfiguration.ts`):
 *
 *   - an alias is consulted ONLY when the canonical name is *absent* — a present but blank
 *     canonical value resolves to the SCHEMA default, not an alias; a present but
 *     malformed value fails as a typed `Config.ConfigError` (via {@link coerceValue}) rather
 *     than being silently masked by a valid alias;
 *   - booleans/enums parse case-insensitively and enums canonicalise, so `camundaConfig` is
 *     neither stricter nor looser than the Promise-side hydration.
 *
 * Resolves to `Option.none` when neither the canonical name nor any alias supplies a value.
 */
const readKey = (key: EnvVarKey): Effect.Effect<Option.Option<unknown>, Config.ConfigError> =>
  Effect.gen(function* () {
    const secret = isSecret(key);
    for (const name of [key, ...allAliases(key)]) {
      const raw: Config.Config<string | Redacted.Redacted<string>> = secret
        ? Config.Redacted(name)
        : Config.String(name);
      const opt = yield* Config.option(raw);
      if (Option.isNone(opt)) continue;
      const trimmed = (
        secret ? Redacted.value(opt.value as Redacted.Redacted<string>) : String(opt.value)
      ).trim();
      // Empty/whitespace-only is treated as unset. Parity with hydrateConfig(): aliases are
      // consulted only when the canonical name is *absent*, so a present-but-blank canonical
      // value yields the SCHEMA default (never an alias); a blank alias falls through.
      if (trimmed === '') {
        if (name === key) return Option.none();
        continue;
      }
      if (secret) return Option.some(Redacted.make(trimmed));
      return Option.some(yield* coerceValue(key, trimmed));
    }
    return Option.none();
  });

/** A key is only read as required when its `requiredWhen` controller matches. */
function isRequired(key: EnvVarKey, resolved: Record<string, unknown>): boolean {
  const cond = requiredWhen(key);
  if (!cond) return false;
  return resolved[cond.key] === cond.equals;
}

/**
 * The typed `Config.ConfigError` raised when a `requiredWhen` key has no usable value —
 * either genuinely unset or present-but-empty/whitespace (which {@link readKey}
 * treats as unset). Surfacing it in the error channel keeps a missing required value a
 * typed failure rather than a runtime throw later in the client.
 */
function missingRequired(key: EnvVarKey): Config.ConfigError {
  return new Config.ConfigError(
    new ConfigProvider.SourceError({ message: `Missing required value for ${key}` })
  );
}

/**
 * Hand a `Redacted` secret to the client as the SDK's own `Secret`, so the credential is
 * never a plain string between the `ConfigProvider` and the point it is sent.
 */
function toOverride(value: unknown): unknown {
  return Redacted.isRedacted(value) ? new Secret(String(Redacted.value(value))) : value;
}

/**
 * Resolve the full Camunda configuration from the ambient `ConfigProvider`, tracking which
 * keys the provider actually *supplied* (as opposed to keys filled from a SCHEMA default).
 *
 * `effective` is the complete map used to evaluate `requiredWhen` controllers and handed
 * to callers; `present` is the subset of keys a value was actually read for. {@link
 * layerFromConfig} forwards only `present` keys as explicit client overrides so the SDK's
 * intent-sensitive inference is not misled by defaulted values (see there).
 *
 * Fails with `Config.ConfigError` when a required value is missing or malformed. Secrets
 * remain `Redacted` in `effective`.
 */
// `@__PURE__` keeps these module-level Effect values tree-shakeable (scripts/check-tree-shaking.mjs).
const resolveConfigSkipping = (skip: ReadonlySet<EnvVarKey>) =>
  Effect.gen(function* () {
    const effective: Record<string, unknown> = {};
    const present = new Set<EnvVarKey>();

    // Pass 1: unconditional keys. A `requiredWhen` controller (today only
    // CAMUNDA_AUTH_STRATEGY) is itself unconditional, so it is always resolved here
    // before pass 2 consults it.
    const conditional: EnvVarKey[] = [];
    for (const key of allKeys()) {
      if (requiredWhen(key)) {
        conditional.push(key);
        continue;
      }
      // A key a structured client option overrides is never read: the option wins, so a
      // malformed provider value for it must not fail the layer (documented precedence).
      const opt = skip.has(key) ? Option.none() : yield* readKey(key);
      if (Option.isSome(opt)) {
        effective[key] = opt.value;
        present.add(key);
      } else {
        const dflt = defaultValue(key);
        if (dflt !== undefined) effective[key] = dflt;
      }
    }

    // Pass 2: keys whose requiredness depends on a value resolved above.
    for (const key of conditional) {
      const opt = skip.has(key) ? Option.none() : yield* readKey(key);
      if (Option.isSome(opt)) {
        effective[key] = opt.value;
        present.add(key);
      } else if (isRequired(key, effective)) {
        // Absent (or present-but-empty) yet required: surface a typed `Config.ConfigError`
        // naming the key, rather than letting an empty value through to a runtime throw.
        return yield* Effect.fail(missingRequired(key));
      }
    }

    return { effective: effective as CamundaConfig, present };
  });

const resolveConfig = /* @__PURE__ */ resolveConfigSkipping(new Set());

/**
 * SCHEMA keys a structured {@link CamundaConfigLayerOptions} field overrides (mirrors the
 * client's own `jobCommandRetry` -> env-key mapping). The structured option takes precedence,
 * so these keys are not read from the provider at all.
 */
function structurallyOverriddenKeys(options?: CamundaConfigLayerOptions): Set<EnvVarKey> {
  const keys = new Set<EnvVarKey>();
  const j = options?.jobCommandRetry;
  if (j?.unfencedFailAndError !== undefined) keys.add('CAMUNDA_JOB_COMMAND_RETRY_UNFENCED');
  if (j?.leaseMarginMs !== undefined) keys.add('CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS');
  return keys;
}

/**
 * Resolve the full Camunda configuration from the ambient `ConfigProvider`.
 *
 * Fails with `Config.ConfigError` when a required value is missing or malformed.
 *
 * Secrets remain `Redacted` in the result; {@link layerFromConfig} unwraps them when
 * constructing the client (as the SDK's own `Secret`). Keys with a `SCHEMA` default always resolve; keys without
 * one are omitted when unset, unless a `requiredWhen` controller makes them required —
 * in which case a missing value is a typed config failure, not a runtime throw.
 */
export const camundaConfig: Effect.Effect<CamundaConfig, Config.ConfigError> =
  /* @__PURE__ */ resolveConfig.pipe(/* @__PURE__ */ Effect.map(({ effective }) => effective));

/**
 * The env map handed to the client by {@link layerFromConfig}. Hydration treats a blank
 * CAMUNDA_SDK_TELEMETRY_LOG as unset (default `false`), but the client's trace-level
 * telemetry auto-enable check reads the raw env value: absent permits auto-enable, while a
 * present-but-blank value suppresses it. {@link readKey} collapses blank to unset, so without
 * forwarding the blank raw value a blank setting would auto-enable HTTP telemetry under the
 * Config layer where env-hydration keeps it off. Forward it so both paths agree.
 */
const telemetryLogEnv = /* @__PURE__ */ Effect.gen(function* () {
  const opt = yield* Config.option(Config.String('CAMUNDA_SDK_TELEMETRY_LOG'));
  const env: Record<string, string> = {};
  if (Option.isSome(opt) && opt.value.trim() === '') env.CAMUNDA_SDK_TELEMETRY_LOG = opt.value;
  return env;
});

// --- Layer ----------------------------------------------------------------------

/**
 * A `Layer` providing {@link CamundaEffect}, configured entirely from the ambient
 * `ConfigProvider` rather than from `process.env`.
 *
 * The client is constructed with `env: {}` so hydration does not fall back to the ambient
 * environment — an unset value fails as a config error instead of being silently picked up
 * from `process.env` (including the telemetry auto-enable check, which reads the same
 * injected source).
 *
 * @example
 * ```ts
 * // Production: read from the environment (the default provider).
 * const program = main.pipe(Effect.provide(layerFromConfig()))
 *
 * // Tests: inject values, no process.env mutation.
 * const testLayer = layerFromConfig().pipe(
 *   Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({
 *     env: { CAMUNDA_AUTH_STRATEGY: 'BASIC', CAMUNDA_BASIC_AUTH_USERNAME: 'demo',
 *            CAMUNDA_BASIC_AUTH_PASSWORD: 'demo' },
 *   })))
 * )
 * ```
 */
export function layerFromConfig(
  options?: CamundaConfigLayerOptions
): Layer.Layer<CamundaEffect, Config.ConfigError> {
  return Layer.effect(CamundaEffect)(
    Effect.all([
      resolveConfigSkipping(structurallyOverriddenKeys(options)),
      telemetryLogEnv,
      // The services of the fiber building the layer (its `Logger`, `MetricRegistry`, …),
      // so out-of-fiber SDK events land in the caller's pipeline — as with `layer()`.
      Effect.context<never>(),
    ]).pipe(
      Effect.flatMap(([{ effective, present }, telemetryEnv, context]) => {
        // Forward ONLY keys the provider actually supplied as explicit overrides. A key left
        // at its SCHEMA default is intentionally omitted so the SDK fills it itself: the
        // Promise client treats `opts.config` as *user intent* (it decides `userSetStrategy`
        // and whether to auto-infer OAUTH / telemetry from it), so passing resolved defaults
        // as overrides would misreport them as user-provided and change behaviour versus
        // env-hydration. Both sides derive defaults from the same SCHEMA, so the effective
        // configuration is identical — only the intent signal is preserved.
        const overrides: Record<string, unknown> = {};
        for (const key of present) overrides[key] = toOverride(effective[key]);
        // A legacy name the SDK promotes outside schema aliases (EXTRA_ALIASES) is itself a
        // schema key, so it can be forwarded while its canonical key was not (blank canonical
        // -> SCHEMA default). Hydration would then promote the legacy value over the resolved
        // canonical one; pin the canonical to the value camundaConfig resolved instead.
        for (const [canonical, legacy] of Object.entries(EXTRA_ALIASES) as [
          EnvVarKey,
          readonly string[],
        ][]) {
          if (overrides[canonical] === undefined && legacy.some((l) => overrides[l] !== undefined))
            overrides[canonical] = toOverride(effective[canonical]);
        }
        try {
          return Effect.succeed(
            buildEffectClient(
              {
                ...options,
                config: overrides as EnvOverrides,
                // Suppress env-hydration (and the env-based telemetry auto-enable check) so the
                // ConfigProvider is the sole source of configuration.
                // A blank CAMUNDA_SDK_TELEMETRY_LOG is forwarded as-is so the auto-enable check
                // sees exactly what env-hydration would (see telemetryLogEnv).
                env: telemetryEnv,
              },
              context
            ) satisfies CamundaEffectClient
          );
        } catch (e) {
          // Client construction validates cross-field config (e.g. a lone mTLS cert path,
          // a malformed CAMUNDA_SDK_VALIDATION). Surface those as typed ConfigErrors; any
          // other exception stays a defect.
          if (e instanceof CamundaConfigurationError) return Effect.fail(invalidValue(e.message));
          throw e;
        }
      })
    )
  );
}
