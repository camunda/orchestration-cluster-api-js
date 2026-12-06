import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { malformedJobField } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 20). */
describe('job frame identity validation', () => {
  const ok = { jobKey: '1', type: 'pay', processInstanceKey: '2' };
  it('accepts a complete identity', () => expect(malformedJobField(ok)).toBeUndefined());
  for (const k of ['jobKey', 'type', 'processInstanceKey'] as const) {
    it(`rejects a missing or empty ${k}`, () => {
      const { [k]: _, ...rest } = ok;
      expect(malformedJobField(rest)).toBe(`job.${k}`);
      expect(malformedJobField({ ...ok, [k]: '' })).toBe(`job.${k}`);
      expect(malformedJobField({ ...ok, [k]: 5 })).toBe(`job.${k}`);
    });
  }
  it('rejects a non-object', () => expect(malformedJobField(null)).toBe('job'));
});

describe('shutdown during a pending transport probe', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeWebSocket.reset?.();
  });
  it('opens no socket after stopAllWorkers()', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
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
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'auto',
        CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
      } as any,
      fetch,
    });
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j: any) => j.complete() } as any);
    await probeSeen;
    await c.stopAllWorkers?.();
    release();
    await new Promise((r) => setTimeout(r, 50));
    const live = FakeWebSocket.instances.filter((s: any) => s.readyState !== 3);
    expect(live).toHaveLength(0);
    expect(w.transport).not.toBe('falcon');
  });
});
