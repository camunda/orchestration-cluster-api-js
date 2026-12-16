import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import {
  detectNano,
  FALCON_LEASE_CAPABILITY,
  nanoSupportsFalconLease,
} from '../src/runtime/falcon/selection';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Leased activation over Falcon (issue #1014).
 *
 * - a `withLease` worker subscribes with `withLease: true` only when the server advertises
 *   lease support (the explicit FALCON_LEASE_CAPABILITY in `nano.capabilities` on
 *   /v2/topology, never inferred from the version);
 * - EVERY terminal job command (completeJob, failJob, throwError) of a leased activation
 *   carries its `jobLeaseToken` on the Falcon frame; unleased commands never carry the field;
 * - a 429/503 resend over REST keeps the token;
 * - against a server that does not advertise leases, `auto` stays on REST and `falcon` refuses
 *   to start, so the fence is never dropped and `withLease` is never sent blind.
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

const leaseTopology = {
  brokers: [],
  nano: {
    engine: 'nanobpmn',
    version: '0.23.0',
    falconPath: '/falcon',
    capabilities: [FALCON_LEASE_CAPABILITY],
  },
};

function client(transport: string, topology: unknown) {
  const calls: Array<{ url: string; body: any }> = [];
  const fetchMock = vi.fn(async (input: unknown, init?: any) => {
    const url = urlOf(input);
    let body: any;
    const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
    try {
      body = typeof raw === 'string' && raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    calls.push({ url, body });
    if (url.endsWith('/v2/topology')) return json(topology);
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
      CAMUNDA_WORKER_TRANSPORT: transport,
    } as any,
    fetch: fetchMock as any,
  });
  return { c, calls };
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('nanoSupportsFalconLease', () => {
  const info = (extra: Record<string, unknown>) =>
    ({ engine: 'nanobpmn', falconPath: '/falcon', ...extra }) as any;
  // Any version, however new, old or oddly formatted, is never proof of lease support.
  it.each([
    undefined,
    '',
    'dev',
    '0.0.19',
    '0.0.20',
    '0.0.21-SNAPSHOT',
    '0.23.0-alpha.1',
    '99.0.0',
  ])('version %s without the capability -> false', (version) => {
    expect(nanoSupportsFalconLease(info({ version }))).toBe(false);
  });
  it.each(['dev', '0.0.1', '0.1.0-SNAPSHOT', undefined])(
    'version %s with the capability -> true',
    (version) => {
      expect(
        nanoSupportsFalconLease(info({ version, capabilities: [FALCON_LEASE_CAPABILITY] }))
      ).toBe(true);
    }
  );
  it('other capabilities only, or no Nano info -> false', () => {
    expect(nanoSupportsFalconLease(info({ capabilities: ['somethingElse'] }))).toBe(false);
    expect(nanoSupportsFalconLease(null)).toBe(false);
  });
  it('detectNano reads string capabilities from /v2/topology', async () => {
    const f = vi.fn(async () =>
      json({ nano: { falconPath: '/falcon', capabilities: [FALCON_LEASE_CAPABILITY, 7] } })
    );
    const nano = await detectNano('http://nano:8080/v2', f as any);
    expect(nano?.capabilities).toEqual([FALCON_LEASE_CAPABILITY]);
    expect(nanoSupportsFalconLease(nano)).toBe(true);
  });
  it('detectNano sends nothing once its signal is aborted, and cancels a pending probe', async () => {
    const f = vi.fn(
      (_u: unknown, init: any) =>
        new Promise<Response>((_r, reject) =>
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        )
    );
    const ac = new AbortController();
    ac.abort();
    expect(await detectNano('http://nano:8080/v2', f as any, {}, 5_000, ac.signal)).toBeNull();
    expect(f).not.toHaveBeenCalled();
    const ac2 = new AbortController();
    const pending = detectNano('http://nano:8080/v2', f as any, {}, 60_000, ac2.signal);
    ac2.abort();
    expect(await pending).toBeNull();
    expect((f.mock.calls[0][1] as any).signal.aborted).toBe(true);
  });
});

type Action = 'complete' | 'fail' | 'error';
const frameOf: Record<Action, string> = {
  complete: 'completeJob',
  fail: 'failJob',
  error: 'throwError',
};
const act = (job: any, action: Action) =>
  action === 'complete'
    ? job.complete({ ok: true })
    : action === 'fail'
      ? job.fail({ errorMessage: 'boom', retries: 1 })
      : job.error({ errorCode: 'E1', errorMessage: 'bad' });

describe.each(['auto', 'falcon'])('withLease over Falcon (CAMUNDA_WORKER_TRANSPORT=%s)', (mode) => {
  it.each(['complete', 'fail', 'error'] as Action[])(
    'leased push, then %s echoes the jobLeaseToken on the Falcon frame',
    async (action) => {
      const { c, calls } = client(mode, leaseTopology);
      const seen: any[] = [];
      const w = c.createJobWorker({
        jobType: 'a',
        withLease: true,
        jobHandler: async (job) => {
          seen.push(job.jobLeaseToken);
          return act(job, action);
        },
      });
      const ws = await FakeWebSocket.next();
      ws.serverSend({ type: 'welcome' });
      await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
      expect(w.transport).toBe('falcon');
      expect(ws.sentOfType('subscribe')[0]).toMatchObject({ jobType: 'a', withLease: true });
      ws.serverSend({
        type: 'job',
        job: { jobKey: '11', type: 'a', processInstanceKey: '1', jobLeaseToken: 'lease-1' },
      });
      await vi.waitFor(() => expect(ws.sentOfType(frameOf[action])).toHaveLength(1));
      expect(seen).toEqual(['lease-1']);
      const frame = ws.sentOfType(frameOf[action])[0];
      expect(frame).toMatchObject({ jobKey: '11', jobLeaseToken: 'lease-1' });
      ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
      await vi.waitFor(() => expect(w.completedJobs).toBe(1));
      // Settled over Falcon: no REST job command was sent.
      expect(calls.some((x) => /\/jobs\/11\//.test(x.url))).toBe(false);
      c.stopAllWorkers();
    }
  );

  it('a 429 on the Falcon frame is resent over REST with the token', async () => {
    const { c, calls } = client(mode, leaseTopology);
    const w = c.createJobWorker({
      jobType: 'a',
      withLease: true,
      jobHandler: (job) => job.complete({ ok: true }),
    });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({
      type: 'job',
      job: { jobKey: '12', type: 'a', processInstanceKey: '1', jobLeaseToken: 'lease-2' },
    });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    ws.serverSend({
      type: 'commandResult',
      corr: ws.sentOfType('completeJob')[0].corr,
      status: 429,
    });
    await vi.waitFor(() => expect(w.completedJobs).toBe(1));
    const rest = calls.find((x) => x.url.endsWith('/jobs/12/completion'));
    expect(rest?.body).toMatchObject({ jobLeaseToken: 'lease-2' });
    c.stopAllWorkers();
  });

  it('accepts the deprecated leaseToken alias on a pushed job', async () => {
    const { c } = client(mode, leaseTopology);
    const w = c.createJobWorker({
      jobType: 'a',
      withLease: true,
      jobHandler: (job) => job.complete(),
    });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({
      type: 'job',
      job: { jobKey: '13', type: 'a', processInstanceKey: '1', leaseToken: 'legacy' },
    });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    expect(ws.sentOfType('completeJob')[0]).toMatchObject({ jobLeaseToken: 'legacy' });
    expect(w.transport).toBe('falcon');
    c.stopAllWorkers();
  });

  it('never runs a leased job pushed without a token (unfenced)', async () => {
    const { c } = client(mode, leaseTopology);
    const handler = vi.fn((job: any) => job.complete());
    c.createJobWorker({ jobType: 'a', withLease: true, jobHandler: handler });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({ type: 'job', job: { jobKey: '14', type: 'a', processInstanceKey: '1' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(handler).not.toHaveBeenCalled();
    expect(ws.sentOfType('completeJob')).toHaveLength(0);
    c.stopAllWorkers();
  });

  it('returns the job credit consumed by a dropped missing-token push', async () => {
    const { c } = client(mode, leaseTopology);
    const handler = vi.fn((job: any) => job.complete());
    c.createJobWorker({ jobType: 'a', withLease: true, maxParallelJobs: 1, jobHandler: handler });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    ws.serverSend({ type: 'job', job: { jobKey: '16', type: 'a', processInstanceKey: '1' } });
    await vi.waitFor(() =>
      expect(ws.sentOfType('jobCredits')).toEqual([expect.objectContaining({ jobType: 'a', n: 1 })])
    );
    expect(handler).not.toHaveBeenCalled();
    c.stopAllWorkers();
  });

  it('an unleased worker never sends withLease or a jobLeaseToken field', async () => {
    const { c } = client(mode, leaseTopology);
    c.createJobWorker({ jobType: 'b', jobHandler: (job) => job.complete() });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
    expect(ws.sentOfType('subscribe')[0]).not.toHaveProperty('withLease');
    ws.serverSend({ type: 'job', job: { jobKey: '15', type: 'b', processInstanceKey: '1' } });
    await vi.waitFor(() => expect(ws.sentOfType('completeJob')).toHaveLength(1));
    expect(ws.sentOfType('completeJob')[0]).not.toHaveProperty('jobLeaseToken');
    c.stopAllWorkers();
  });
});

describe('withLease against a server without Falcon lease support', () => {
  // A version far above any release with leases, but no explicit capability: unsupported.
  const oldNano = {
    brokers: [],
    nano: { engine: 'nanobpmn', version: '99.0.0', falconPath: '/falcon' },
  };
  it('auto: stays on REST (fenced) and never sends withLease', async () => {
    const { c, calls } = client('auto', oldNano);
    const w = c.createJobWorker({ jobType: 'a', withLease: true, jobHandler: (j) => j.complete() });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    await vi.waitFor(() =>
      expect(calls.some((x) => x.url.endsWith('/jobs/activation'))).toBe(true)
    );
    const activation = calls.find((x) => x.url.endsWith('/jobs/activation'));
    expect(activation?.body).toMatchObject({ withLease: true });
    expect(ws.sentOfType('subscribe')).toHaveLength(0);
    c.stopAllWorkers();
  });

  it('falcon: refuses to start with a clear error', async () => {
    const { c, calls } = client('falcon', oldNano);
    const w: any = c.createJobWorker({
      jobType: 'a',
      withLease: true,
      autoStart: false,
      jobHandler: (j) => j.complete(),
    });
    const sel = w._selectTransport();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await expect(sel).rejects.toThrow(/leased activation over Falcon/);
    expect(ws.sentOfType('subscribe')).toHaveLength(0);
    expect(calls.some((x) => x.url.endsWith('/jobs/activation'))).toBe(false);
    c.stopAllWorkers();
  });
});

describe('withLease: configure() while the lease capability probe is pending', () => {
  it('falcon: reselects for the new endpoint instead of failing on the obsolete probe', async () => {
    let releaseOld: (() => void) | undefined;
    let oldProbes = 0;
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = urlOf(input);
      if (url.endsWith('/v2/topology')) {
        if (url.includes('nano1')) {
          oldProbes += 1;
          // Hold the old endpoint's lease probe until the test reconfigures.
          if (oldProbes === 1) await new Promise<void>((r) => (releaseOld = r));
          return json({
            brokers: [],
            nano: { engine: 'nanobpmn', version: '0.0.19', falconPath: '/falcon' },
          });
        }
        return json(leaseTopology);
      }
      return new Response(null, { status: 204 });
    });
    const cfg = {
      CAMUNDA_REST_ADDRESS: 'http://nano1:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_WORKER_TRANSPORT: 'falcon',
    } as any;
    const c: any = createCamundaClient({ config: cfg, fetch: fetchMock as any });
    const w: any = c.createJobWorker({
      jobType: 'a',
      withLease: true,
      autoStart: false,
      jobHandler: (j: any) => j.complete(),
    });
    const sel = w._selectTransport().then(
      () => 'ok',
      (e: Error) => e.message
    );
    // Welcome every socket the selection opens.
    // The loop's last pending next() may time out after `stop`; it is caught
    // and awaited below so no rejection escapes the test.
    let stop = false;
    const welcomer = (async () => {
      while (!stop) {
        let ws: FakeWebSocket;
        try {
          ws = await FakeWebSocket.next();
        } catch {
          return;
        }
        ws.serverSend({ type: 'welcome' });
      }
    })();
    await vi.waitFor(() => expect(releaseOld).toBeTypeOf('function'), { timeout: 3000 });
    c.configure({ config: { ...cfg, CAMUNDA_REST_ADDRESS: 'http://nano2:8080' } });
    releaseOld?.();
    const result = await sel;
    stop = true;
    expect(result).not.toMatch(/leased activation over Falcon/);
    c.stopAllWorkers();
    await welcomer;
  });
});

describe('withLease: no topology request after shutdown', () => {
  const topologyCalls = (calls: Array<{ url: string }>) =>
    calls.filter((x) => x.url.endsWith('/v2/topology')).length;

  it('falcon: stopAllWorkers during the handshake issues no lease probe', async () => {
    const { c, calls } = client('falcon', leaseTopology);
    const w: any = c.createJobWorker({
      jobType: 'a',
      withLease: true,
      autoStart: false,
      jobHandler: (j) => j.complete(),
    });
    const sel = w._selectTransport().catch(() => {});
    const ws = await FakeWebSocket.next();
    c.stopAllWorkers();
    ws.serverSend({ type: 'welcome' });
    await sel;
    await new Promise((r) => setTimeout(r, 30));
    expect(topologyCalls(calls)).toBe(0);
    expect(ws.sentOfType('subscribe')).toHaveLength(0);
  });

  it('falcon: leaseSupport() on a selection closed by shutdown sends nothing', async () => {
    const { c, calls } = client('falcon', leaseTopology);
    const w: any = c.createJobWorker({ jobType: 'b', jobHandler: (j) => j.complete() });
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(w.transport).toBe('falcon'));
    const { selectWorkerTransport } = await import('../src/runtime/falcon/selection');
    const selection: any = await selectWorkerTransport(c as any);
    c.stopAllWorkers();
    expect(await selection.leaseSupport()).toBe(false);
    expect(topologyCalls(calls)).toBe(0);
  });

  it('falcon: shutdown cancels a pending lease probe', async () => {
    let probeSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (input: unknown, init?: any) => {
      if (urlOf(input).endsWith('/v2/topology')) {
        probeSignal = init?.signal;
        return new Promise<Response>((_r, reject) =>
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        );
      }
      return new Response(null, { status: 204 });
    });
    const c: any = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
      fetch: fetchMock as any,
    });
    const w: any = c.createJobWorker({
      jobType: 'a',
      withLease: true,
      autoStart: false,
      jobHandler: (j: any) => j.complete(),
    });
    const sel = w._selectTransport().catch(() => {});
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome' });
    await vi.waitFor(() => expect(probeSignal).toBeDefined());
    c.stopAllWorkers();
    expect(probeSignal?.aborted).toBe(true);
    await sel;
    expect(ws.sentOfType('subscribe')).toHaveLength(0);
  });
});
