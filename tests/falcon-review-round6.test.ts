import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FalconTransport } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 6). */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('a create that fails before any frame is sent returns its credit', () => {
  it('an unencodable payload does not leak the only submission credit', async () => {
    const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
    const p = t.connect();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 1 });
    await p;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(
      t.createInstance({ processDefinitionId: 'p', variables: circular, submitTimeoutMs: 50 })
    ).rejects.toThrow();
    const ok = t.createInstance({ processDefinitionId: 'p', submitTimeoutMs: 50 });
    await vi.waitFor(() => {
      const frames = ws.sentOfType('createInstance');
      expect(frames).toHaveLength(1);
    });
    ok.catch(() => {});
    t.close();
  });
});

describe('the worker reads its transport mode when it starts, not when built', () => {
  it('a worker built under rest uses falcon after configure() switches to falcon', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 })
    );
    const c = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
      fetch: fetchMock as any,
    });
    const w = c.createJobWorker({
      jobType: 'x',
      autoStart: false,
      jobHandler: (j: any) => j.complete(),
    } as any);
    c.configure({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
    });
    w.start();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(w.transport).toBe('falcon'));
    expect(fetchMock.mock.calls.some((a: any) => String(a[0]).includes('/jobs/activation'))).toBe(
      false
    );
    c.stopAllWorkers();
  });
});
