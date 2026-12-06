import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 7). */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('REST fallbacks check the endpoint when they send, not only when called', () => {
  it.each([
    ['completeJob', { jobKey: '1', variables: {}, jobLeaseToken: 'L' }],
    ['failJob', { jobKey: '1', retries: 1, jobLeaseToken: 'L' }],
    ['throwJobError', { jobKey: '1', errorCode: 'E', jobLeaseToken: 'L' }],
    ['updateJob', { jobKey: '1', changeset: {} }],
    ['cancelProcessInstance', { processInstanceKey: '1' }],
  ])(
    '%s: a reconfigure during request validation does not reach the new server',
    async (op, req) => {
      const t = new FalconTransport({ url: 'ws://nano/falcon', WebSocket: FakeWebSocket as any });
      const p = t.connect();
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome' });
      await p;
      let address = 'http://a';
      const sent: unknown[] = [];
      let release!: () => void;
      const validating = new Promise<void>((r) => (release = r));
      const send = async function (this: any) {
        await validating; // like the generated operations' validation await
        sent.push(this._client);
        return 'rest';
      };
      const rest: any = {
        _client: 'client',
        getConfig: () => ({ restAddress: address }),
        completeJob: send,
        failJob: send,
        throwJobError: send,
        updateJob: send,
        cancelProcessInstance: send,
      };
      const c: any = falconCommandClient(rest, t);
      const result = c[op](req);
      address = 'http://b';
      release();
      await expect(result).rejects.toThrow(/endpoint changed/);
      expect(sent).toEqual([]);
      t.close();
    }
  );
});

describe('job frames without variables or headers reach handlers as empty objects', () => {
  it('omitted variables/customHeaders default to {}', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
      fetch: vi.fn(async () => new Response('{}', { status: 200 })) as any,
    });
    const seen: any[] = [];
    c.createJobWorker({
      jobType: 'a',
      jobHandler: (job: any) => {
        seen.push({ v: job.variables, h: job.customHeaders });
        return job.complete();
      },
    } as any);
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({ type: 'job', job: { jobKey: '5', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ v: {}, h: {} });
    c.stopAllWorkers();
  });
});
