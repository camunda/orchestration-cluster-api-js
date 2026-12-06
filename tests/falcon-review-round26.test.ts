import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { falconSelectionKey } from '../src/runtime/falcon/selection';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fix (PR 844, round 26): configure() while worker selection is pending. */
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

const fetch = vi.fn(async (input: any) => {
  const url = String(input?.url ?? input);
  if (url.endsWith('/v2/topology')) {
    await new Promise((r) => setTimeout(r, 5));
    return json({ nano: { falconPath: '/falcon' } });
  }
  return new Response(null, { status: 204 });
}) as any;

const base = {
  CAMUNDA_REST_ADDRESS: 'http://nano:8080',
  CAMUNDA_AUTH_STRATEGY: 'BASIC',
  CAMUNDA_BASIC_AUTH_USERNAME: 'u',
  CAMUNDA_BASIC_AUTH_PASSWORD: 'p1',
  CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
  CAMUNDA_WORKER_TRANSPORT: 'falcon',
} as any;

describe('configure() during pending selection', () => {
  for (const delay of [0, 1, 3, 6, 8, 12]) {
    it(`never pairs a stale socket with the current key (configure after ${delay}ms)`, async () => {
      const c: any = createCamundaClient({ config: base, fetch });
      const w: any = c.createJobWorker({
        jobType: 'a',
        jobHandler: (j: any) => j.complete(),
      } as any);
      await new Promise((r) => setTimeout(r, delay));
      c.configure({ config: { ...base, CAMUNDA_REST_ADDRESS: 'http://nano2:8080' } } as any);
      const welcomed = new Set<any>();
      await vi
        .waitFor(() => {
          for (const ws of FakeWebSocket.instances)
            if (!welcomed.has(ws)) {
              welcomed.add(ws);
              ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
            }
          expect(w.transport).not.toBe('pending');
        })
        .catch(() => {});
      // configure() mid-probe may fail start closed (endpoint changed): that is safe. What must
      // never happen is a Falcon selection paired with a key it was not selected for.
      if (w.transport === 'falcon') {
        expect(w._falconKey).toBe(falconSelectionKey(c));
        const last = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
        expect(last.url).toContain('nano2');
      } else {
        expect(w._falconKey).toBeUndefined();
      }
      c.stopAllWorkers();
    });
  }
});
