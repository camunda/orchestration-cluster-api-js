import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon review fixes (PR 844, round 19): configure() can change the transport mode or TLS
 * settings while selection is pending. The worker reselects until the selection matches the
 * configuration current when it resolves, so it never starts on a stale Falcon selection.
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
    ['mode switched to rest', { CAMUNDA_WORKER_TRANSPORT: 'rest' }],
    [
      'custom TLS',
      { CAMUNDA_MTLS_CA: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----' },
    ],
  ];
  for (const [name, change] of changes) {
    it(`auto: ${name} mid-probe ends on REST`, async () => {
      vi.stubGlobal('WebSocket', FakeWebSocket);
      const { c, fetch, release, probeSeen } = setup('auto');
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j: any) => j.complete() } as any);
      await probeSeen;
      c.configure({ config: { ...base('auto'), ...change } as any, fetch });
      release();
      // The ineligible configuration stops the connect before credentials are sent.
      await vi.waitFor(() => expect(w.transport).toBe('rest'));
      expect(FakeWebSocket.instances).toHaveLength(0);
      w.stop();
      await c.stopAllWorkers?.();
    });
  }
});
