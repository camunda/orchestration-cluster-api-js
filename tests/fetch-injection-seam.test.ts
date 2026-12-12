import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * Contract for the public transport-injection seam `opts.fetch` (#460).
 *
 * An injected `fetch` must fully replace the network: every outbound request the SDK
 * makes — generated operations, the OAuth token exchange done by the auth interceptor,
 * and job-worker activation / completion — must reach it. The global `fetch` is replaced
 * with a spy that fails the test if anything bypasses the seam. The seam must survive
 * `configure()` re-wiring and compose with telemetry wrapping.
 */

type Call = { url: string; method: string };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function fakeTransport() {
  const calls: Call[] = [];
  let served = false;
  const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
    const url = req ? req.url : String(input);
    const method = (init?.method || req?.method || 'GET').toUpperCase();
    calls.push({ url, method });
    if (url.includes('/oauth/token')) {
      return jsonResponse({ access_token: 'tok', expires_in: 3600, token_type: 'Bearer' });
    }
    if (url.endsWith('/topology')) {
      return jsonResponse({
        brokers: [],
        clusterSize: 1,
        partitionsCount: 1,
        replicationFactor: 1,
        gatewayVersion: '8.9.0',
        lastCompletedChangeId: '-1',
      });
    }
    if (url.endsWith('/process-instances/search')) {
      return jsonResponse({ items: [], page: { totalItems: 0, hasMoreTotalItems: false } });
    }
    if (url.endsWith('/process-instances')) {
      return jsonResponse({
        processDefinitionId: 'p',
        processDefinitionVersion: 1,
        processDefinitionKey: '2251799813685249',
        processInstanceKey: '2251799813685250',
        tenantId: '<default>',
        variables: {},
        tags: [],
      });
    }
    if (url.endsWith('/jobs/activation')) {
      const jobs = served
        ? []
        : [
            {
              type: 'seam-job',
              processDefinitionId: 'p',
              processDefinitionVersion: 1,
              elementId: 'task',
              customHeaders: {},
              worker: 'w',
              retries: 3,
              deadline: Date.now() + 60_000,
              variables: {},
              tenantId: '<default>',
              jobKey: '2251799813685251',
              processInstanceKey: '2251799813685250',
              processDefinitionKey: '2251799813685249',
              elementInstanceKey: '2251799813685252',
              kind: 'BPMN_ELEMENT',
              listenerEventType: 'UNSPECIFIED',
              userTask: null,
              tags: [],
              rootProcessInstanceKey: null,
            },
          ];
      served = true;
      return jsonResponse({ jobs });
    }
    if (/\/jobs\/\d+\/completion$/.test(url)) {
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ title: 'unexpected', status: 404 }, 404);
  });
  return { impl, calls };
}

const OAUTH_CONFIG = {
  CAMUNDA_REST_ADDRESS: 'http://seam.test',
  CAMUNDA_AUTH_STRATEGY: 'OAUTH',
  CAMUNDA_OAUTH_URL: 'http://idp.test/oauth/token',
  CAMUNDA_CLIENT_ID: 'id',
  CAMUNDA_CLIENT_SECRET: 'secret',
  CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
  // The seam covers HTTP traffic; the Falcon WebSocket transport is out of scope.
  CAMUNDA_WORKER_TRANSPORT: 'rest',
} as const;

describe('opts.fetch transport-injection seam', () => {
  const realFetch = globalThis.fetch;
  let globalSpy: ReturnType<typeof vi.fn>;
  let bypassed: Promise<never>;
  let cleanups: Array<() => Promise<unknown> | unknown>;

  beforeEach(() => {
    cleanups = [];
    let reject!: (e: Error) => void;
    bypassed = new Promise<never>((_, r) => {
      reject = r;
    });
    bypassed.catch(() => {});
    globalSpy = vi.fn(async () => {
      const err = new Error('request bypassed the injected fetch');
      reject(err);
      throw err;
    });
    globalThis.fetch = globalSpy as any;
  });
  afterEach(async () => {
    // Stop workers first (also on failure/timeout paths) so no polling outlives the test.
    for (const c of cleanups) await c();
    globalThis.fetch = realFetch;
  });

  it('routes every outbound request (operations, OAuth token, job worker) through the injected fetch', async () => {
    const t = fakeTransport();
    const client = createCamundaClient({
      config: OAUTH_CONFIG as any,
      env: {},
      fetch: t.impl,
    });
    cleanups.push(() => client.stopAllWorkers());

    await client.getTopology();
    await client.searchProcessInstances({}, { consistency: { waitUpToMs: 0 } });
    await client.createProcessInstance({ processDefinitionId: 'p' } as any);

    const completed = new Promise<void>((resolve, reject) => {
      client.createJobWorker({
        jobType: 'seam-job',
        jobTimeoutMs: 30_000,
        maxParallelJobs: 1,
        pollIntervalMs: 10,
        jobHandler: async (job) => {
          try {
            const r = await job.complete();
            resolve();
            return r;
          } catch (e) {
            reject(e);
            throw e;
          }
        },
      });
    });
    // Fail fast if any worker request bypasses the seam (the worker swallows such errors).
    await Promise.race([completed, bypassed]);
    await client.stopAllWorkers();

    expect(globalSpy).not.toHaveBeenCalled();
    const paths = t.calls.map(
      (c) => `${c.method} ${new URL(c.url).host}${new URL(c.url).pathname}`
    );
    expect(paths).toContain('POST idp.test/oauth/token');
    expect(paths.some((p) => p.endsWith('/v2/topology'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/v2/process-instances/search'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/v2/process-instances'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/v2/jobs/activation'))).toBe(true);
    expect(paths.some((p) => /\/v2\/jobs\/\d+\/completion$/.test(p))).toBe(true);
  });

  it('keeps the injected fetch across configure() and under telemetry wrapping', async () => {
    const t = fakeTransport();
    const hooks = { beforeRequest: vi.fn(), afterResponse: vi.fn() };
    const client = createCamundaClient({
      config: OAUTH_CONFIG as any,
      env: {},
      fetch: t.impl,
      telemetry: { hooks: hooks as any },
    });
    await client.getTopology();
    // Re-wire without passing fetch: the injected transport must be preserved.
    client.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://seam2.test' } as any });
    await client.getTopology();
    // Re-wire with telemetry only.
    client.configure({ telemetry: { hooks: hooks as any } });
    await client.getTopology();

    expect(globalSpy).not.toHaveBeenCalled();
    const topo = t.calls.filter((c) => c.url.endsWith('/topology')).map((c) => new URL(c.url).host);
    expect(topo).toEqual(['seam.test', 'seam2.test', 'seam2.test']);
    expect(hooks.beforeRequest).toHaveBeenCalled();
  });

  it('a fetch passed to configure() replaces the transport', async () => {
    const a = fakeTransport();
    const b = fakeTransport();
    const client = createCamundaClient({ config: OAUTH_CONFIG as any, env: {}, fetch: a.impl });
    client.configure({ fetch: b.impl });
    await client.getTopology();
    expect(globalSpy).not.toHaveBeenCalled();
    expect(a.calls.filter((c) => c.url.endsWith('/topology'))).toHaveLength(0);
    expect(b.calls.filter((c) => c.url.endsWith('/topology'))).toHaveLength(1);
  });
});
