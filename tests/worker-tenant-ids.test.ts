import { Effect, Fiber, Layer } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { CamundaEffect, createCamundaEffectClient } from '../src/effect';
import { runWorkerLoop } from '../src/effect-worker';
import { ThreadedJobWorker } from '../src/runtime/threadedJobWorker';
import { resolveWorkerTenantScope } from '../src/runtime/workerTenants';

/**
 * Issue #180 — multi-tenant job activation through every worker entry point.
 *
 * Class-scoped: EVERY public config-accepting worker entry point (JobWorker,
 * ThreadedJobWorker, the Effect worker) must activate against the configured tenant set,
 * resolved as explicit `tenantIds` → `CAMUNDA_TENANT_IDS` → `[CAMUNDA_DEFAULT_TENANT_ID]`.
 * Each case runs against a real client so the client configuration path is exercised.
 */

type Body = Record<string, unknown>;

function recordingFetch(bodies: Body[]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/\/jobs\/activation\b/.test(url)) {
      const raw =
        typeof init?.body === 'string'
          ? init.body
          : input instanceof Request
            ? await input.text()
            : '{}';
      bodies.push(JSON.parse(raw || '{}'));
    }
    return new Response(JSON.stringify({ jobs: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

interface WorkerTenantCfg {
  tenantIds?: string[];
  tenantFilter?: 'PROVIDED' | 'ASSIGNED';
}

type EntryPoint = (env: Record<string, string>, cfg: WorkerTenantCfg) => Promise<Body>;

const baseEnv = { CAMUNDA_REST_ADDRESS: 'http://localhost:8080' };

const entryPoints: Record<string, EntryPoint> = {
  async createJobWorker(env, cfg) {
    const bodies: Body[] = [];
    const client = createCamundaClient({
      config: { ...baseEnv, ...env },
      fetch: recordingFetch(bodies) as unknown as typeof fetch,
    });
    const worker = client.createJobWorker({
      jobType: 'tenant-test',
      jobHandler: async (job) => job.complete(),
      pollIntervalMs: 60_000,
      ...cfg,
    });
    try {
      await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0));
      return bodies[0];
    } finally {
      worker.stop();
    }
  },
  async ThreadedJobWorker(env, cfg) {
    const bodies: Body[] = [];
    const client = createCamundaClient({
      config: { ...baseEnv, ...env },
      fetch: recordingFetch(bodies) as unknown as typeof fetch,
    });
    // Same constructor createThreadedJobWorker uses, with a stub pool (no real threads).
    const pool: any = {
      ready: Promise.resolve(),
      size: 1,
      busyCount: 0,
      idleCount: 1,
      getIdleWorker: () => undefined,
      dispatch: () => false,
    };
    const worker = new ThreadedJobWorker(client, pool, {
      jobType: 'tenant-test',
      handlerModule: '/dev/null',
      pollIntervalMs: 60_000,
      ...cfg,
    });
    try {
      await vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0));
      return bodies[0];
    } finally {
      worker.stop();
    }
  },
  async effectWorker(env, cfg) {
    const bodies: Body[] = [];
    const camunda = createCamundaEffectClient({
      config: { ...baseEnv, ...env },
      fetch: recordingFetch(bodies) as unknown as typeof fetch,
    });
    const program = Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop<void>({
          type: 'tenant-test',
          handler: () => Effect.void,
          pollInterval: '1 hour',
          ...cfg,
        })
      );
      yield* Effect.promise(() => vi.waitFor(() => expect(bodies.length).toBeGreaterThan(0)));
      yield* Fiber.interrupt(fiber);
      return bodies[0];
    }).pipe(Effect.provide(Layer.succeed(CamundaEffect, camunda)));
    return Effect.runPromise(program);
  },
};

describe('worker tenant scope — issue #180', () => {
  for (const [name, activate] of Object.entries(entryPoints)) {
    describe(name, () => {
      it('activates for CAMUNDA_TENANT_IDS when only the env var is set', async () => {
        const body = await activate({ CAMUNDA_TENANT_IDS: 'tenant-a, tenant-b' }, {});
        expect(body.tenantIds).toEqual(['tenant-a', 'tenant-b']);
      });

      it('activates for JobWorkerConfig.tenantIds when only the config is set', async () => {
        const body = await activate({}, { tenantIds: ['tenant-x'] });
        expect(body.tenantIds).toEqual(['tenant-x']);
      });

      it('explicit tenantIds win over CAMUNDA_TENANT_IDS', async () => {
        const body = await activate(
          { CAMUNDA_TENANT_IDS: 'tenant-a,tenant-b' },
          { tenantIds: ['tenant-x', 'tenant-y'] }
        );
        expect(body.tenantIds).toEqual(['tenant-x', 'tenant-y']);
      });

      it('falls back to [CAMUNDA_DEFAULT_TENANT_ID] when neither is set', async () => {
        const body = await activate({ CAMUNDA_DEFAULT_TENANT_ID: 'tenant-d' }, {});
        expect(body.tenantIds).toEqual(['tenant-d']);
      });

      it('passes tenantFilter and sends no tenantIds for ASSIGNED', async () => {
        const body = await activate(
          { CAMUNDA_TENANT_IDS: 'tenant-a' },
          { tenantIds: ['tenant-x'], tenantFilter: 'ASSIGNED' }
        );
        expect(body.tenantFilter).toBe('ASSIGNED');
        expect(body.tenantIds).toBeUndefined();
      });
    });
  }
});

describe('resolveWorkerTenantScope', () => {
  it('ignores empty explicit lists and blank entries', () => {
    expect(
      resolveWorkerTenantScope({ tenantIds: [' '] }, { tenantIds: [], defaultTenantId: 'd' })
    ).toEqual({ tenantIds: ['d'] });
  });

  it('omits tenantIds when nothing is configured', () => {
    expect(resolveWorkerTenantScope({}, undefined)).toEqual({});
  });

  it('keeps tenantFilter PROVIDED alongside tenantIds', () => {
    expect(resolveWorkerTenantScope({ tenantIds: ['a'], tenantFilter: 'PROVIDED' }, {})).toEqual({
      tenantIds: ['a'],
      tenantFilter: 'PROVIDED',
    });
  });
});

describe('configuration hydration', () => {
  it('hydrates CAMUNDA_TENANT_IDS into config.tenantIds (raw split; workers normalise)', () => {
    const client = createCamundaClient({
      config: { ...baseEnv, CAMUNDA_TENANT_IDS: 'a, b,,c ' },
    });
    expect(client.getConfig().tenantIds).toEqual(['a', ' b', '', 'c ']);
    expect(resolveWorkerTenantScope({}, client.getConfig())).toEqual({
      tenantIds: ['a', 'b', 'c'],
    });
  });

  it('falls back to the default tenant when CAMUNDA_TENANT_IDS holds only blanks', () => {
    const client = createCamundaClient({ config: { ...baseEnv, CAMUNDA_TENANT_IDS: ' , ' } });
    expect(resolveWorkerTenantScope({}, client.getConfig()).tenantIds).toEqual([
      client.getConfig().defaultTenantId,
    ]);
  });

  it('defaults config.tenantIds to [] when unset', () => {
    const client = createCamundaClient({ config: baseEnv });
    expect(client.getConfig().tenantIds).toEqual([]);
  });
});
