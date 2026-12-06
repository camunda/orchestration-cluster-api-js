import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Falcon review fixes (PR 844, round 17): pushed Falcon jobs never pass through the generated
 * activateJobs response validation, so a worker on a client with response validation enabled
 * stays on REST (auto) or fails to start (forced falcon) instead of silently skipping it.
 */
describe('response validation keeps job workers on REST', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeWebSocket.reset?.();
  });
  const make = (transport: string, validation: string) =>
    createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: transport,
        CAMUNDA_SDK_VALIDATION: validation,
      } as any,
      // The topology probe advertises Falcon, so only the validation guard keeps workers on REST.
      fetch: vi.fn(async (input: any) =>
        String(input?.url ?? input).includes('/topology')
          ? new Response('{"nano":{"falconPath":"/falcon"}}', { status: 200 })
          : new Response('{"jobs":[]}', { status: 200 })
      ) as any,
    });

  for (const mode of ['strict', 'warn', 'fanatical']) {
    it(`auto: res:${mode} stays on REST without opening a socket`, async () => {
      vi.stubGlobal('WebSocket', FakeWebSocket);
      const before = FakeWebSocket.instances.length;
      const c = make('auto', `req:none,res:${mode}`);
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j: any) => j.complete() } as any);
      await vi.waitFor(() => expect(w.transport).toBe('rest'));
      expect(FakeWebSocket.instances.length).toBe(before);
      w.stop();
      await c.stopAllWorkers?.();
    });
  }

  it('forced falcon: response validation fails to start instead of being skipped', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const before = FakeWebSocket.instances.length;
    const c = make('falcon', 'req:none,res:strict');
    const errors: unknown[] = [];
    const w = c.createJobWorker({
      jobType: 'a',
      autoStart: false,
      jobHandler: (j: any) => j.complete(),
    } as any);
    (w as any)._log.error = (...a: unknown[]) => errors.push(a);
    w.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(String((errors[0] as any[])[1])).toMatch(/validation/i);
    expect(FakeWebSocket.instances.length).toBe(before);
    w.stop();
  });
});
