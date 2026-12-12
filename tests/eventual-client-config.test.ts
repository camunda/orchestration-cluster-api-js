import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

// Regression for https://github.com/camunda/orchestration-cluster-api-js/issues/821:
// eventually consistent calls must resolve their poll default from the CLIENT's
// configuration, never by hydrating (and validating) process.env.

function ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ENV_KEYS = [
  'CAMUNDA_AUTH_STRATEGY',
  'CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS',
  'CAMUNDA_BASIC_AUTH_USERNAME',
  'CAMUNDA_BASIC_AUTH_PASSWORD',
  'CAMUNDA_CLIENT_ID',
  'CAMUNDA_CLIENT_SECRET',
];

describe('eventual consistency uses client config, not process.env', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.useRealTimers();
  });

  it('runtime eventualPoll never hydrates configuration itself', () => {
    const src = readFileSync(join(__dirname, '../src/runtime/eventual.ts'), 'utf8');
    expect(src).not.toMatch(/hydrateConfig/);
  });

  it('every generated client eventualPoll call passes the client poll default', () => {
    const src = readFileSync(join(__dirname, '../src/gen/operations.gen.ts'), 'utf8');
    const calls = src.split('\n').filter((l) => l.includes('eventualPoll('));
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/pollDefaultMs:/);
  });

  it('every generated facade eventualPoll call passes a poll default', () => {
    const src = readFileSync(join(__dirname, '../src/facade/operations.gen.ts'), 'utf8');
    const calls = src.split('\n').filter((l) => l.includes('eventualPoll('));
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toMatch(/pollDefaultMs:/);
    expect(src).not.toMatch(/hydrateConfig/);
  });

  for (const strategy of ['BASIC', 'OAUTH']) {
    it(`search with consistency succeeds with incomplete ${strategy} in process.env`, async () => {
      process.env.CAMUNDA_AUTH_STRATEGY = strategy;
      const client = createCamundaClient({
        env: {},
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:4567',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_SDK_LOG_LEVEL: 'silent',
        } as any,
        fetch: vi
          .fn()
          .mockImplementation(() => Promise.resolve(ok({ items: [], page: { totalItems: 0 } }))),
      });
      await expect(
        client.searchProcessInstances({}, { consistency: { waitUpToMs: 0 } })
      ).resolves.toBeDefined();
      await expect(
        client.searchJobs({} as any, { consistency: { waitUpToMs: 0 } })
      ).resolves.toBeDefined();
    });
  }

  it('honours CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS from client config', async () => {
    vi.useFakeTimers();
    process.env.CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS = '5000';
    let calls = 0;
    const client = createCamundaClient({
      env: {},
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:4567',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_LOG_LEVEL: 'silent',
        CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS: 30,
      } as any,
      fetch: vi.fn().mockImplementation(() => {
        calls++;
        return Promise.resolve(ok(calls < 2 ? { items: [] } : { items: [{ id: 1 }] }));
      }),
    });
    const p = client.searchJobs({} as any, { consistency: { waitUpToMs: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30);
    const r: any = await p;
    expect(r.items.length).toBe(1);
    expect(calls).toBe(2);
  });
});
