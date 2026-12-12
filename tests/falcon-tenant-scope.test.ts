import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #180: Falcon subscriptions carry no tenant filter and serve only the '<default>'
 * tenant. Every tenant scope other than ['<default>'] — explicit `tenantIds`,
 * `CAMUNDA_TENANT_IDS`, or `tenantFilter: 'ASSIGNED'` — must keep the worker on REST (auto)
 * or reject startup without subscribing (forced falcon).
 */
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const base = {
  CAMUNDA_REST_ADDRESS: 'http://nano:8080',
  CAMUNDA_AUTH_STRATEGY: 'NONE',
  CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
};

function setup(transport: 'auto' | 'falcon', env: Record<string, string>, opts: any) {
  const calls: string[] = [];
  const fetch = vi.fn(async (input: any) => {
    const url = String(input?.url ?? input);
    calls.push(url);
    if (url.endsWith('/v2/topology')) return json({ nano: { falconPath: '/falcon' } });
    if (url.endsWith('/jobs/activation')) {
      await new Promise((r) => setTimeout(r, 20));
      return json({ jobs: [] });
    }
    return new Response(null, { status: 204 });
  }) as any;
  const config = { ...base, CAMUNDA_WORKER_TRANSPORT: transport, ...env } as any;
  const c = createCamundaClient({ config, fetch });
  const w = c.createJobWorker({
    jobType: 'a',
    maxParallelJobs: 1,
    autoStart: false,
    jobHandler: (j: any) => j.complete(),
    ...opts,
  } as any);
  const errors: unknown[] = [];
  (w as any)._log.error = (...a: unknown[]) => errors.push(a);
  w.start();
  return { c, w, calls, errors, config };
}

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

const scopes: Array<[string, Record<string, string>, any]> = [
  ['explicit tenantIds', {}, { tenantIds: ['t1', 't2'] }],
  ['explicit tenantIds incl. <default>', {}, { tenantIds: ['<default>', 't1'] }],
  ['CAMUNDA_TENANT_IDS', { CAMUNDA_TENANT_IDS: 't1,t2' }, {}],
  ['tenantFilter ASSIGNED', {}, { tenantFilter: 'ASSIGNED' }],
];

describe('Falcon eligibility of worker tenant scopes', () => {
  for (const [name, env, opts] of scopes) {
    it(`auto + ${name}: falls back to REST`, async () => {
      const { c, w, calls } = setup('auto', env, opts);
      await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
      expect(w.transport).toBe('rest');
      expect(FakeWebSocket.instances.length).toBe(0);
      c.stopAllWorkers();
    });

    it(`forced falcon + ${name}: rejects startup without subscribing`, async () => {
      const { c, w, calls, errors } = setup('falcon', env, opts);
      await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
      expect(w.transport).not.toBe('falcon');
      expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
      for (const ws of FakeWebSocket.instances) expect(ws.sentOfType('subscribe')).toHaveLength(0);
      c.stopAllWorkers();
    });
  }

  it("explicit ['<default>'] overriding CAMUNDA_TENANT_IDS stays Falcon-eligible", async () => {
    const { c, w } = setup('auto', { CAMUNDA_TENANT_IDS: 't1,t2' }, { tenantIds: ['<default>'] });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    expect(w.transport).toBe('falcon');
    c.stopAllWorkers();
  });

  it('configure() changing CAMUNDA_TENANT_IDS after subscription switches to REST', async () => {
    const { c, w, calls, config } = setup('auto', {}, {});
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    expect(w.transport).toBe('falcon');
    c.configure({ config: { ...config, CAMUNDA_TENANT_IDS: 't1,t2' } } as any);
    ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
    c.stopAllWorkers();
  });
});
