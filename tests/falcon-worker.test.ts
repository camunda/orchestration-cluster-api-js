import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Job-worker transport selection (issue #843).
 *
 * - default (`rest`): no probe, the worker reports `rest` immediately;
 * - `auto` against a server without Falcon (Camunda 8): one topology probe per
 *   client, every worker on REST;
 * - `auto` against Nano: every worker — including those created while the probe
 *   is in flight — streams over one Falcon socket, with the same handler API;
 * - `falcon`: no probe; a failed connection is an error, not a silent REST fallback.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function urlOf(input: unknown): string {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : (input as Request).url;
}

function client(transport: string | undefined, topology: unknown) {
  const calls: string[] = [];
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((r) => {
    releaseProbe = r;
  });
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = urlOf(input);
    calls.push(url);
    if (url.endsWith('/v2/topology')) {
      await probeGate;
      return json(topology);
    }
    if (url.endsWith('/v2/jobs/activation')) {
      await new Promise((r) => setTimeout(r, 20));
      return json({ jobs: [] });
    }
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://nano:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      ...(transport ? { CAMUNDA_WORKER_TRANSPORT: transport } : {}),
    } as any,
    fetch: fetchMock as any,
  });
  return { c, calls, releaseProbe };
}

const nanoTopology = { brokers: [], nano: { engine: 'nanobpmn', falconPath: '/falcon' } };

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('CAMUNDA_WORKER_TRANSPORT', () => {
  it('defaults to rest: no probe, worker.transport is rest from creation', async () => {
    const { c, calls } = client(undefined, nanoTopology);
    const w = c.createJobWorker({ jobType: 't', jobHandler: (j) => j.complete() });
    expect(w.transport).toBe('rest');
    await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
    expect(calls.filter((u) => u.endsWith('/topology'))).toHaveLength(0);
    expect(FakeWebSocket.instances).toHaveLength(0);
    c.stopAllWorkers();
  });

  it('auto against Camunda 8 (no Falcon advertised): one probe per client, all workers on REST', async () => {
    const { c, calls, releaseProbe } = client('auto', { brokers: [] });
    const a = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const b = c.createJobWorker({ jobType: 'b', jobHandler: (j) => j.complete() });
    expect(a.transport).toBe('pending');
    releaseProbe();
    await vi.waitFor(() => expect(a.transport).toBe('rest'));
    expect(b.transport).toBe('rest');
    const late = c.createJobWorker({ jobType: 'c', jobHandler: (j) => j.complete() });
    await vi.waitFor(() => expect(late.transport).toBe('rest'));
    expect(calls.filter((u) => u.endsWith('/topology'))).toHaveLength(1);
    await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
    expect(FakeWebSocket.instances).toHaveLength(0);
    c.stopAllWorkers();
  });

  it('auto against Nano: workers created during the probe wait for it and stream over one socket', async () => {
    const { c, calls, releaseProbe } = client('auto', nanoTopology);
    const handled: string[] = [];
    const mk = (jobType: string) =>
      c.createJobWorker({
        jobType,
        maxParallelJobs: 2,
        jobHandler: (job) => {
          handled.push(String(job.jobKey));
          return job.complete({ done: true });
        },
      });
    const a = mk('a');
    const b = mk('b');
    releaseProbe();
    const ws = await FakeWebSocket.next();
    expect(ws.url).toBe('ws://nano:8080/falcon');
    ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(2));
    expect(a.transport).toBe('falcon');
    expect(b.transport).toBe('falcon');
    expect(ws.sentOfType('subscribe')[0]).toMatchObject({ jobType: 'a', jobCredits: 2 });

    ws.serverSend({ type: 'job', job: { jobKey: '11', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    expect(ws.sentOfType('completeJob')[0]).toMatchObject({
      jobKey: '11',
      variables: { done: true },
    });
    // The slot (and the credit it returns) is held until Nano acknowledges the completion.
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sentOfType('jobCredits')).toEqual([]);
    ws.serverSend({
      type: 'commandResult',
      corr: ws.sentOfType('completeJob')[0].corr,
      status: 204,
    });
    await vi.waitFor(() =>
      expect(ws.sentOfType('jobCredits')).toEqual([{ type: 'jobCredits', jobType: 'a', n: 1 }])
    );
    expect(handled).toEqual(['11']);
    // No REST activation and exactly one probe and one socket for the client.
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    expect(calls.filter((u) => u.endsWith('/topology'))).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(1);

    c.stopAllWorkers();
    expect(ws.closedWith).toBe(1000);
  });

  it('auto against Nano: a handler error fails the job over Falcon with decremented retries', async () => {
    const { c, releaseProbe } = client('auto', nanoTopology);
    c.createJobWorker({
      jobType: 'a',
      jobHandler: () => {
        throw new Error('boom');
      },
    });
    releaseProbe();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({
      type: 'job',
      job: { jobKey: '7', type: 'a', processInstanceKey: '1', retries: 3 },
    });
    await vi.waitFor(() => expect(ws.sentOfType('failJob')).toHaveLength(1));
    expect(ws.sentOfType('failJob')[0]).toMatchObject({
      jobKey: '7',
      retries: 2,
      errorMessage: 'boom',
    });
    c.stopAllWorkers();
  });

  async function nanoWorker(handler: (job: any) => any) {
    const h = client('auto', nanoTopology);
    h.c.createJobWorker({ jobType: 'a', maxParallelJobs: 1, jobHandler: handler });
    h.releaseProbe();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({
      type: 'job',
      job: { jobKey: '9', type: 'a', processInstanceKey: '1', retries: 3 },
    });
    return { ...h, ws };
  }

  it('a rejected ack (404) is attributed to the job and no failJob follows', async () => {
    let outcome: unknown;
    const { c, ws } = await nanoWorker(async (job) => {
      try {
        return await job.complete();
      } catch (e) {
        outcome = e;
        throw e;
      }
    });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    ws.serverSend({
      type: 'commandResult',
      corr: ws.sentOfType('completeJob')[0].corr,
      status: 404,
    });
    await vi.waitFor(() => expect(outcome).toMatchObject({ status: 404 }));
    await vi.waitFor(() => expect(ws.sentOfType('jobCredits')).toHaveLength(1));
    expect(ws.sentOfType('failJob')).toHaveLength(0);
    c.stopAllWorkers();
  });

  for (const status of [204, 404] as const) {
    it(`the slot (job credit) is held until the handler ends, even after a final ack (${status})`, async () => {
      let finish!: () => void;
      const handlerDone = new Promise<void>((r) => (finish = r));
      const { c, ws } = await nanoWorker(async (job) => {
        try {
          await job.complete();
        } catch {
          // a handler may catch a failed command and keep working
        }
        await handlerDone;
        return { __jobActionReceipt: true } as any;
      });
      await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
      ws.serverSend({
        type: 'commandResult',
        corr: ws.sentOfType('completeJob')[0].corr,
        status,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(ws.sentOfType('jobCredits')).toEqual([]);
      finish();
      await vi.waitFor(() => expect(ws.sentOfType('jobCredits')).toHaveLength(1));
      c.stopAllWorkers();
    });
  }

  it('a backpressure ack (503) re-sends the command over REST', async () => {
    const { c, ws, calls } = await nanoWorker((job) => job.complete({ x: 1 }));
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    ws.serverSend({
      type: 'commandResult',
      corr: ws.sentOfType('completeJob')[0].corr,
      status: 503,
    });
    await vi.waitFor(() =>
      expect(calls.some((u) => u.endsWith('/v2/jobs/9/completion'))).toBe(true)
    );
    await vi.waitFor(() => expect(ws.sentOfType('jobCredits')).toHaveLength(1));
    c.stopAllWorkers();
  });

  // Issue #916: a 5xx ack other than 503 means the command may have been applied.
  for (const status of [500, 502, 504] as const) {
    it(`a ${status} ack is an unknown outcome: one command, no REST resend, no failJob, slot freed`, async () => {
      let outcome: any;
      const { c, ws, calls } = await nanoWorker(async (job) => {
        try {
          return await job.complete();
        } catch (e) {
          outcome = e;
          throw e;
        }
      });
      await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
      ws.serverSend({
        type: 'commandResult',
        corr: ws.sentOfType('completeJob')[0].corr,
        status,
      });
      await vi.waitFor(() => expect(outcome?.outcomeUnknown).toBe(true));
      expect(outcome.status).toBe(status);
      await vi.waitFor(() => expect(ws.sentOfType('jobCredits')).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(ws.sentOfType('completeJob')).toHaveLength(1);
      expect(ws.sentOfType('failJob')).toHaveLength(0);
      expect(calls.some((u) => u.includes('/v2/jobs/9/'))).toBe(false);
      c.stopAllWorkers();
    });
  }

  it('a link drop with the ack outstanding is an unknown outcome: no failJob follows', async () => {
    let outcome: any;
    const { c, ws } = await nanoWorker(async (job) => {
      try {
        return await job.complete();
      } catch (e) {
        outcome = e;
        throw e;
      }
    });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    ws.close();
    await vi.waitFor(() => expect(outcome?.outcomeUnknown).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sentOfType('failJob')).toHaveLength(0);
    c.stopAllWorkers();
  });

  it('auto against Nano with a WebSocket that never completes the handshake falls back to REST', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const { c, calls, releaseProbe } = client('auto', nanoTopology);
      const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
      releaseProbe();
      await FakeWebSocket.next();
      // Default CAMUNDA_FALCON_CONNECT_TIMEOUT_MS is 30s.
      await vi.advanceTimersByTimeAsync(31_000);
      await vi.waitFor(() => expect(w.transport).toBe('rest'));
      await vi.waitFor(() => expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(true));
      c.stopAllWorkers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falcon: connects without probing, and a failed connection does not fall back to REST', async () => {
    const { c, calls } = client('falcon', {});
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j) => j.complete() });
    const ws = await FakeWebSocket.next();
    ws.onerror?.();
    await new Promise((r) => setTimeout(r, 30));
    expect(w.transport).toBe('pending');
    expect(calls.filter((u) => u.endsWith('/topology'))).toHaveLength(0);
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });
});

describe('Falcon worker contracts (review round 2)', () => {
  it('auto: a withLease worker uses Falcon against a Nano that advertises falconPath (issue #1084)', async () => {
    // nanoTopology carries falconPath but no capabilities: falconPath alone implies leases.
    const { c, calls, releaseProbe } = client('auto', nanoTopology);
    releaseProbe();
    const w = c.createJobWorker({ jobType: 'a', withLease: true, jobHandler: (j) => j.complete() });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    expect(ws.sentOfType('subscribe')[0]).toMatchObject({ withLease: true });
    expect(w.transport).toBe('falcon');
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });

  it('falcon: a withLease worker is rejected by a server without lease support, not silently unfenced', async () => {
    const { c, calls, releaseProbe } = client('falcon', {});
    releaseProbe();
    const w = c.createJobWorker({ jobType: 'a', withLease: true, jobHandler: (j) => j.complete() });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await new Promise((r) => setTimeout(r, 30));
    expect(w.transport).toBe('pending');
    expect(ws.sentOfType('subscribe')).toHaveLength(0);
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });

  it('falcon: a subscription failure does not fall back to REST', async () => {
    const { c, calls } = client('falcon', {});
    const w: any = c.createJobWorker({
      jobType: 'c',
      autoStart: false,
      jobHandler: (j) => j.complete(),
    });
    const sel = w._selectTransport();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await sel;
    expect(w.transport).toBe('falcon');
    w._falcon = { subscribe: () => Promise.reject(new Error('sub failed')) };
    await w._beginFalcon(0);
    expect(w.transport).not.toBe('rest');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });

  it('falcon: a subscription failure is retried, not left as a silently dead worker', async () => {
    const { c, calls } = client('falcon', {});
    const w: any = c.createJobWorker({
      jobType: 'c',
      autoStart: false,
      pollBackoffMinMs: 1,
      pollBackoffMaxMs: 2,
      jobHandler: (j) => j.complete(),
    });
    const sel = w._selectTransport();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await sel;
    let attempts = 0;
    w._falcon = {
      subscribe: () => {
        attempts += 1;
        return attempts < 3 ? Promise.reject(new Error('sub failed')) : Promise.resolve();
      },
      unsubscribe() {},
    };
    await w._beginFalcon(0);
    await vi.waitFor(() => expect(attempts).toBe(3));
    expect(w._falconSub).not.toBeNull();
    expect(w.transport).toBe('falcon');
    expect(calls.some((u) => u.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });

  it('falcon: stop() ends the subscribe retry loop', async () => {
    const { c } = client('falcon', {});
    const w: any = c.createJobWorker({
      jobType: 'c',
      autoStart: false,
      pollBackoffMinMs: 5,
      pollBackoffMaxMs: 5,
      jobHandler: (j) => j.complete(),
    });
    const sel = w._selectTransport();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await sel;
    let attempts = 0;
    w._falcon = {
      subscribe: () => {
        attempts += 1;
        return Promise.reject(new Error('sub failed'));
      },
      unsubscribe() {},
    };
    await w._beginFalcon(0);
    w.stop();
    const seen = attempts;
    await new Promise((r) => setTimeout(r, 40));
    expect(attempts).toBe(seen);
    c.stopAllWorkers();
  });

  it('a slot is not returned while a non-awaited completion is unacknowledged', async () => {
    const { c, releaseProbe } = client('auto', nanoTopology);
    c.createJobWorker({
      jobType: 'a',
      maxParallelJobs: 1,
      jobHandler: (job) => {
        void job.complete().catch(() => {});
        return undefined as any;
      },
    });
    releaseProbe();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({ type: 'job', job: { jobKey: '5', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(ws.sentOfType('jobCredits')).toEqual([]);
    ws.serverSend({
      type: 'commandResult',
      corr: ws.sentOfType('completeJob')[0].corr,
      status: 204,
    });
    await vi.waitFor(() => expect(ws.sentOfType('jobCredits')).toHaveLength(1));
    c.stopAllWorkers();
  });
});
