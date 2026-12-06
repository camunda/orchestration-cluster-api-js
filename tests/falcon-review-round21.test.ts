import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 21): configure() after a Falcon worker subscribed. */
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

function setup(transport: 'auto' | 'falcon') {
  const calls: string[] = [];
  const fetch = vi.fn(async (input: any) => {
    const url = String(input?.url ?? input);
    calls.push(url);
    if (url.endsWith('/v2/topology')) return json({ nano: { falconPath: '/falcon' } });
    if (url.endsWith('/v2/jobs/activation')) {
      await new Promise((r) => setTimeout(r, 20));
      return json({ jobs: [] });
    }
    return new Response(null, { status: 204 });
  }) as any;
  const config = { ...base, CAMUNDA_WORKER_TRANSPORT: transport } as any;
  const c = createCamundaClient({ config, fetch });
  const handled: string[] = [];
  const w = c.createJobWorker({
    jobType: 'a',
    jobHandler: (j: any) => {
      handled.push(String(j.jobKey));
      return j.complete();
    },
  } as any);
  return { c, w, calls, handled, config };
}

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

const changes: Array<[string, Record<string, string>]> = [
  ['default tenant', { CAMUNDA_DEFAULT_TENANT_ID: 'other' }],
  ['response validation', { CAMUNDA_SDK_VALIDATION: 'req:none,res:strict' }],
];

describe('reconfiguration after a Falcon subscription', () => {
  for (const [what, change] of changes) {
    it(`auto: a ${what} change moves the worker to REST and does not run pushed jobs`, async () => {
      const { c, w, calls, handled, config } = setup('auto');
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      expect(w.transport).toBe('falcon');
      c.configure({ config: { ...config, ...change } } as any);
      ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
      await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
      expect(handled).toEqual([]);
      expect(w.transport).toBe('rest');
      c.stopAllWorkers();
    });

    it(`falcon: a ${what} change stops the worker instead of running pushed jobs`, async () => {
      const { c, w, calls, handled, config } = setup('falcon');
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      c.configure({ config: { ...config, ...change } } as any);
      ws.serverSend({ type: 'job', job: { jobKey: '7', type: 'a', processInstanceKey: '1' } });
      await new Promise((r) => setTimeout(r, 50));
      expect(handled).toEqual([]);
      expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
      expect((w as any)._stopped).toBe(true);
      c.stopAllWorkers();
    });
  }
});
