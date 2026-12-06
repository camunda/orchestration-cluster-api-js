import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon review fixes (PR 844, round 18): configure() can change the tenant or response
 * validation while transport selection is pending. The worker re-checks eligibility once
 * selection resolves, so it falls back to REST (auto) or fails to start (forced falcon).
 */
describe('reconfiguration during a gated transport probe', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeWebSocket.reset?.();
  });
  const base = (transport: string) => ({
    CAMUNDA_REST_ADDRESS: 'http://nano:8080',
    CAMUNDA_AUTH_STRATEGY: 'NONE',
    CAMUNDA_WORKER_TRANSPORT: transport,
    CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
  });
  const setup = (transport: string) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let probed!: () => void;
    const probeSeen = new Promise<void>((r) => {
      probed = r;
    });
    const fetch = vi.fn(async (input: any) => {
      if (String(input?.url ?? input).includes('/topology')) {
        probed();
        await gate;
        return new Response('{"nano":{"falconPath":"/falcon"}}', { status: 200 });
      }
      return new Response('{"jobs":[]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;
    const c = createCamundaClient({ config: base(transport) as any, fetch });
    return { c, fetch, release, probeSeen };
  };
  const changes: Array<[string, Record<string, string>]> = [
    ['response validation', { CAMUNDA_SDK_VALIDATION: 'req:none,res:strict' }],
    ['tenant', { CAMUNDA_DEFAULT_TENANT_ID: 'other-tenant' }],
  ];

  for (const [name, change] of changes) {
    it(`auto: ${name} enabled mid-probe falls back to REST`, async () => {
      vi.stubGlobal('WebSocket', FakeWebSocket);
      const { c, fetch, release, probeSeen } = setup('auto');
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j: any) => j.complete() } as any);
      await probeSeen;
      c.configure({ config: { ...base('auto'), ...change } as any, fetch });
      release();
      // Complete the handshake so selection resolves to Falcon.
      (await FakeWebSocket.next()).serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(w.transport).toBe('rest'));
      w.stop();
      await c.stopAllWorkers?.();
    });

    it(`forced falcon: ${name} enabled mid-probe fails to start`, async () => {
      vi.stubGlobal('WebSocket', FakeWebSocket);
      const { c, fetch, release } = setup('falcon');
      const w = c.createJobWorker({
        jobType: 'a',
        autoStart: false,
        jobHandler: (j: any) => j.complete(),
      } as any);
      const errors: unknown[] = [];
      (w as any)._log.error = (...a: unknown[]) => errors.push(a);
      w.start();
      release();
      // Forced falcon may skip the probe: gate on the pending handshake instead.
      const ws = await FakeWebSocket.next();
      c.configure({ config: { ...base('falcon'), ...change } as any, fetch });
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(w.transport).not.toBe('falcon');
      w.stop();
    });
  }
});
