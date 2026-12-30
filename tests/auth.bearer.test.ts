import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { configuredSecretsForRedaction } from '../src/runtime/auth';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

const TOKEN = 'nano-static-token-1234567890';

describe('BEARER auth strategy (static token)', () => {
  let server: http.Server;
  let base: string;
  const seen: { url?: string; auth?: string }[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v2/topology')) {
        res.end(
          JSON.stringify({
            brokers: [],
            clusterSize: 1,
            partitionsCount: 1,
            replicationFactor: 1,
            gatewayVersion: '8.9.0',
            lastCompletedChangeId: '-1',
            clusterId: null,
          })
        );
      } else {
        res.end(JSON.stringify({}));
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('sends Authorization: Bearer <token> on the topology probe and on REST operations', async () => {
    const camunda = createCamundaClient({
      config: {
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: TOKEN,
        CAMUNDA_REST_ADDRESS: base,
      },
    });
    seen.length = 0;
    await camunda.getTopology();
    await camunda.getLicense().catch(() => undefined);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.find((s) => s.url?.startsWith('/v2/topology'))?.auth).toBe(`Bearer ${TOKEN}`);
    for (const s of seen) expect(s.auth).toBe(`Bearer ${TOKEN}`);
    // Exposed for wrapping transports (e.g. Falcon WebSocket upgrade in @nanobpm/nano-sdk).
    expect((await camunda.getAuthHeaders()).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('infers BEARER when only CAMUNDA_BEARER_TOKEN is set', () => {
    const h = hydrateConfig({ env: {}, overrides: { CAMUNDA_BEARER_TOKEN: TOKEN } });
    expect(h.config.auth.strategy).toBe('BEARER');
    expect(h.config.auth.bearer?.token?.reveal()).toBe(TOKEN);
  });

  it('keeps OAuth inference precedence when OAuth credentials are also present', () => {
    const h = hydrateConfig({
      env: {},
      overrides: {
        CAMUNDA_BEARER_TOKEN: TOKEN,
        CAMUNDA_OAUTH_URL: 'https://auth.example',
        CAMUNDA_CLIENT_ID: 'cid',
        CAMUNDA_CLIENT_SECRET: 'csec',
      },
    });
    expect(h.config.auth.strategy).toBe('OAUTH');
  });

  it('does not override an explicit strategy', () => {
    const h = hydrateConfig({
      env: {},
      overrides: { CAMUNDA_AUTH_STRATEGY: 'NONE', CAMUNDA_BEARER_TOKEN: TOKEN },
    });
    expect(h.config.auth.strategy).toBe('NONE');
  });

  it('rejects BEARER without a token at client construction', () => {
    expect(() => createCamundaClient({ config: { CAMUNDA_AUTH_STRATEGY: 'BEARER' } })).toThrow(
      /CAMUNDA_BEARER_TOKEN/
    );
  });

  it('redacts the token in config dumps', () => {
    const h = hydrateConfig({
      env: {},
      overrides: { CAMUNDA_AUTH_STRATEGY: 'BEARER', CAMUNDA_BEARER_TOKEN: TOKEN },
    });
    expect(JSON.stringify(h.redacted)).not.toContain(TOKEN);
    expect(h.redacted.CAMUNDA_BEARER_TOKEN).toBeDefined();
  });
  // Class guard: a configured credential must stay redactable no matter which strategy wins.
  describe.each([
    ['explicit NONE', { CAMUNDA_AUTH_STRATEGY: 'NONE' }],
    [
      'OAuth inferred',
      {
        CAMUNDA_OAUTH_URL: 'https://auth.example',
        CAMUNDA_CLIENT_ID: 'cid',
        CAMUNDA_CLIENT_SECRET: 'csec-1234567890',
      },
    ],
    ['explicit BASIC', { CAMUNDA_AUTH_STRATEGY: 'BASIC', CAMUNDA_BASIC_AUTH_USERNAME: 'u' }],
    ['explicit BEARER', { CAMUNDA_AUTH_STRATEGY: 'BEARER' }],
  ] as const)('redaction with mixed credentials (%s)', (_name, extra) => {
    const BASIC_PW = 'basic-password-1234567890';
    const h = hydrateConfig({
      env: {},
      overrides: {
        ...extra,
        CAMUNDA_BEARER_TOKEN: TOKEN,
        CAMUNDA_BASIC_AUTH_USERNAME: 'u',
        CAMUNDA_BASIC_AUTH_PASSWORD: BASIC_PW,
      },
    });
    it('keeps every configured credential available for redaction', () => {
      const secrets = configuredSecretsForRedaction(h.config);
      expect(secrets).toContain(TOKEN);
      expect(secrets).toContain(BASIC_PW);
    });
  });
});
