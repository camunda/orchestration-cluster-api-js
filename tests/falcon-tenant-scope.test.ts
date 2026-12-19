import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1090: the Falcon `subscribe` frame carries `tenantIds` and `tenantFilter` (REST
 * `activateJobs` semantics), so every resolved tenant scope — explicit `tenantIds`,
 * `CAMUNDA_TENANT_IDS`, or `tenantFilter: 'ASSIGNED'` — subscribes over Falcon under both
 * `auto` and `falcon`, sends its tenants, and replays them on every reconnect.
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

const scopes: Array<[string, Record<string, string>, any, any]> = [
  ['explicit tenantIds', {}, { tenantIds: ['t1', 't2'] }, { tenantIds: ['t1', 't2'] }],
  [
    'explicit tenantIds incl. <default>',
    {},
    { tenantIds: ['<default>', 't1'] },
    { tenantIds: ['<default>', 't1'] },
  ],
  ['CAMUNDA_TENANT_IDS', { CAMUNDA_TENANT_IDS: 't1,t2' }, {}, { tenantIds: ['t1', 't2'] }],
  ['tenantFilter ASSIGNED', {}, { tenantFilter: 'ASSIGNED' }, { tenantFilter: 'ASSIGNED' }],
];

const tenantsOf = (f: any) => ({
  ...(f.tenantIds !== undefined ? { tenantIds: f.tenantIds } : {}),
  ...(f.tenantFilter !== undefined ? { tenantFilter: f.tenantFilter } : {}),
});

describe('Falcon subscriptions carry the worker tenant scope', () => {
  for (const [name, env, opts, expected] of scopes) {
    for (const mode of ['auto', 'falcon'] as const) {
      it(`${mode} + ${name}: subscribes over Falcon with its tenants, replayed on reconnect`, async () => {
        const { c, w, calls, errors } = setup(mode, env, opts);
        const ws = await FakeWebSocket.next();
        ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
        await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
        expect(w.transport).toBe('falcon');
        expect(errors).toEqual([]);
        expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
        expect(tenantsOf(ws.sentOfType('subscribe')[0])).toEqual(expected);
        ws.close();
        const ws2 = await FakeWebSocket.next();
        ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
        await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
        expect(tenantsOf(ws2.sentOfType('subscribe')[0])).toEqual(expected);
        c.stopAllWorkers();
      });
    }
  }

  it('the default tenant is sent as the tenant set', async () => {
    const { c } = setup('auto', {}, {});
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    expect(tenantsOf(ws.sentOfType('subscribe')[0])).toEqual({ tenantIds: ['<default>'] });
    c.stopAllWorkers();
  });

  for (const mode of ['auto', 'falcon'] as const) {
    it(`${mode}: configure() changing the default tenant re-subscribes with the new tenant set`, async () => {
      const { c, w, calls, config, errors } = setup(mode, {}, {});
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      c.configure({ config: { ...config, CAMUNDA_DEFAULT_TENANT_ID: 't9' } } as any);
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(2));
      expect(tenantsOf(ws.sentOfType('subscribe')[1])).toEqual({ tenantIds: ['t9'] });
      expect(w.transport).toBe('falcon');
      expect(errors).toEqual([]);
      expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
      // A pushed job is still run.
      ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
      await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
      // A reconnect replays the new tenant set.
      ws.close();
      const ws2 = await FakeWebSocket.next();
      ws2.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws2.sentOfType('subscribe')).toHaveLength(1));
      expect(tenantsOf(ws2.sentOfType('subscribe')[0])).toEqual({ tenantIds: ['t9'] });
      c.stopAllWorkers();
    });
  }
});

describe('Falcon worker after a tenant-scope change (PR review round 2)', () => {
  it('does not run a job dispatched for the old tenant scope', async () => {
    const { c, config } = setup('auto', {}, { maxParallelJobs: 2 });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    c.configure({ config: { ...config, CAMUNDA_DEFAULT_TENANT_ID: 't9' } } as any);
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(2));
    ws.serverSend({
      type: 'job',
      job: { jobKey: '1', type: 'a', processInstanceKey: '1', tenantId: '<default>' },
    });
    ws.serverSend({
      type: 'job',
      job: { jobKey: '2', type: 'a', processInstanceKey: '1', tenantId: 't9' },
    });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(ws.sentOfType('completeJob').map((f: any) => f.jobKey)).toEqual(['2']);
    c.stopAllWorkers();
  });

  it('a replaced same-type worker never reclaims the newer worker subscription', async () => {
    const { c, config } = setup('auto', {}, {});
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    // A newer worker of the same type with explicit tenants replaces the subscription.
    const w2 = c.createJobWorker({
      jobType: 'a',
      maxParallelJobs: 1,
      tenantIds: ['pinned'],
      jobHandler: (j: any) => j.complete(),
    } as any);
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(2));
    c.configure({ config: { ...config, CAMUNDA_DEFAULT_TENANT_ID: 't9' } } as any);
    await new Promise((r) => setTimeout(r, 30));
    // The old worker's inherited scope changed, but it must not re-send its own subscription.
    const subs = ws.sentOfType('subscribe') as any[];
    expect(subs.every((f) => f.tenantIds?.[0] !== 't9')).toBe(true);
    w2.stop();
    c.stopAllWorkers();
  });
});
