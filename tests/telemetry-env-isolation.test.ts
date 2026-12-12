/*
 * Telemetry auto-enablement must read the same env source as hydration: an injected `env`
 * isolates the client from `process.env['CAMUNDA_SDK_TELEMETRY_LOG']` (#469 provider isolation).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

const base = { CAMUNDA_AUTH_STRATEGY: 'NONE', CAMUNDA_SDK_LOG_LEVEL: 'trace' };
const allows = (env: Record<string, string>) =>
  (createCamundaClient({ env }) as any)._telemetryLogEnvAllowsAuto() as boolean;

describe('telemetry auto-enable env isolation', () => {
  afterEach(() => vi.unstubAllEnvs());

  for (const ambient of ['false', 'true', undefined]) {
    it(`ignores ambient CAMUNDA_SDK_TELEMETRY_LOG=${ambient} under an injected env`, () => {
      if (ambient !== undefined) vi.stubEnv('CAMUNDA_SDK_TELEMETRY_LOG', ambient);
      expect(allows(base)).toBe(true);
      expect(allows({ ...base, CAMUNDA_SDK_TELEMETRY_LOG: 'false' })).toBe(false);
    });
  }

  it('configure({ env }) re-targets the auto-enable check to the new env source', () => {
    const client = createCamundaClient({ env: base }) as any;
    expect(client._telemetryLogEnvAllowsAuto()).toBe(true);
    client.configure({ env: { ...base, CAMUNDA_SDK_TELEMETRY_LOG: 'false' } });
    expect(client._telemetryLogEnvAllowsAuto()).toBe(false);
    client.configure({ env: base });
    expect(client._telemetryLogEnvAllowsAuto()).toBe(true);
  });
});
