/**
 * A structured layerFromConfig option (jobCommandRetry) overrides its provider key, so a
 * malformed provider value for an overridden key must not fail the layer.
 */
import { ConfigProvider, Effect, Exit, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { CamundaEffect } from '../src/effect';
import { layerFromConfig } from '../src/effect-config';

function build(env: Record<string, string>, opts: Parameters<typeof layerFromConfig>[0]) {
  const layer = layerFromConfig(opts).pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
  );
  return Effect.runPromiseExit(Effect.provide(Effect.asVoid(CamundaEffect), layer));
}

describe('layerFromConfig: structured options win over invalid provider values', () => {
  const cases = [
    ['CAMUNDA_JOB_COMMAND_RETRY_LEASE_MARGIN_MS', 'not-an-int', { leaseMarginMs: 2000 }],
    ['CAMUNDA_JOB_COMMAND_RETRY_UNFENCED', 'bogus', { unfencedFailAndError: 'off' as const }],
  ] as const;
  for (const [key, bad, jobCommandRetry] of cases) {
    it(`${key} overridden by jobCommandRetry`, async () => {
      expect(Exit.isSuccess(await build({ [key]: bad }, { jobCommandRetry }))).toBe(true);
    });
    it(`${key} still validated without the override`, async () => {
      expect(Exit.isFailure(await build({ [key]: bad }, {}))).toBe(true);
    });
  }
});
