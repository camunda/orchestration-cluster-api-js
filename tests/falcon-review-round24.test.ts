import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { createTestClock } from '../src/runtime/clock';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 24): configure() during startup jitter must not
 * let the pending continuation subscribe with the captured (stale) Falcon transport. */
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

describe('configure() during Falcon startup jitter', () => {
  for (const mode of ['auto', 'falcon'] as const) {
    it(`${mode} → rest: never subscribes over the stale transport`, async () => {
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
      const config = {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
        CAMUNDA_WORKER_TRANSPORT: mode,
      } as any;
      // Hold every sleep until advance(): the jitter cannot expire before configure() runs.
      const clock = createTestClock({ autoAdvance: false });
      const c = createCamundaClient({
        config,
        fetch,
        clock,
        random: { next: () => 0.75 },
      } as any);
      // Jitter is drawn at createJobWorker(): pin it to 150ms via the client's random source.
      const w: any = c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        startupJitterMaxSeconds: 0.2,
        jobHandler: (j: any) => j.complete(),
      } as any);
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
      await vi.waitFor(() => expect(w._falcon).not.toBeNull());
      await vi.waitFor(() => expect(clock.sleeps).toContain(150));
      c.configure({ config: { ...config, CAMUNDA_WORKER_TRANSPORT: 'rest' } } as any);
      // Release the (now stale) jitter continuation; it must not subscribe.
      await clock.advance(1000);
      await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
      expect(ws.sentOfType('subscribe')).toHaveLength(0);
      expect(w.transport).toBe('rest');
      expect(w._falconSub).toBeNull();
      c.stopAllWorkers();
    });
  }
});

describe('Falcon pushes beyond maxParallelJobs', () => {
  it('never runs more handlers than capacity, whatever frames arrive', async () => {
    const fetch = vi.fn(async (input: any) => {
      const url = String(input?.url ?? input);
      if (url.endsWith('/v2/topology')) return json({ nano: { falconPath: '/falcon' } });
      return new Response(null, { status: 204 });
    }) as any;
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
      fetch,
    });
    const started: string[] = [];
    const w: any = c.createJobWorker({
      jobType: 'a',
      maxParallelJobs: 2,
      jobHandler: (j: any) => {
        started.push(String(j.jobKey));
        return new Promise(() => {}); // hold every slot
      },
    } as any);
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    for (const k of ['1', '2', '3', '2', '4']) {
      ws.serverSend({ type: 'job', job: { jobKey: k, type: 'a', processInstanceKey: '1' } });
    }
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual(['1', '2']);
    c.stopAllWorkers();
  });
});
