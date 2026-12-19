import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { closeFalconTransport, selectWorkerTransport } from '../src/runtime/falcon/selection';
import { FalconTransport, falconCommandClient } from '../src/runtime/falcon/transport';
import { executeJobCommandWithRetry, JOB_COMMAND_PRIOR_ATTEMPT } from '../src/runtime/retry';
import { FakeWebSocket } from './falcon-fake-ws';

/** Falcon review fixes (PR 844, round 13). */

afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

async function openTransport(opts: Partial<ConstructorParameters<typeof FalconTransport>[0]> = {}) {
  const t = new FalconTransport({
    url: 'ws://nano/falcon',
    WebSocket: FakeWebSocket as any,
    ...opts,
  });
  const p = t.connect();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', heartbeatMs: 0, credits: 10 });
  await p;
  return { t, ws };
}

const COMMANDS: Array<[string, any, string]> = [
  ['completeJob', { jobKey: '1', variables: {} }, 'completeJob'],
  ['failJob', { jobKey: '1', retries: 1, errorMessage: 'x' }, 'failJob'],
  ['throwJobError', { jobKey: '1', errorCode: 'E' }, 'throwError'],
];

describe('request validation is never bypassed by Falcon frames', () => {
  it.each(COMMANDS)('%s goes over REST while request validation is enabled', async (op, req) => {
    const { t, ws } = await openTransport();
    const calls: string[] = [];
    const rest: any = {
      _validation: { settings: { req: 'strict' } },
      getConfig: () => ({ restAddress: 'http://a' }),
      [op]: async () => {
        calls.push(op);
        return 'rest';
      },
    };
    const c: any = falconCommandClient(rest, t, 'http://a');
    await expect(c[op](req)).resolves.toBe('rest');
    expect(calls).toEqual([op]);
    expect(ws.sent.map((s) => JSON.parse(s).type)).not.toContain(op);
    t.close();
  });

  it.each(COMMANDS)(
    '%s uses a Falcon frame when request validation is off',
    async (op, req, frame) => {
      const { t, ws } = await openTransport();
      const rest: any = {
        _validation: { settings: { req: 'none' } },
        getConfig: () => ({ restAddress: 'http://a' }),
        [op]: async () => 'rest',
      };
      const c: any = falconCommandClient(rest, t, 'http://a');
      void c[op](req).catch(() => {});
      expect(ws.sent.map((s) => JSON.parse(s).type)).toContain(frame);
      t.close();
    }
  );
});

describe('a 429/503 Falcon ack makes the REST resend a retry', () => {
  it.each(COMMANDS)(
    '%s: the REST resend carries the not-applied Falcon attempt',
    async (op, req) => {
      const { t, ws } = await openTransport();
      const seen: any[] = [];
      const rest: any = {
        getConfig: () => ({ restAddress: 'http://a' }),
        [op]: async (_r: unknown, opts: any) => {
          seen.push(opts?.jobCommandRetry?.[JOB_COMMAND_PRIOR_ATTEMPT]);
          return 'rest';
        },
      };
      const c: any = falconCommandClient(rest, t, 'http://a');
      const result = c[op](req);
      const sent = JSON.parse(ws.sent[ws.sent.length - 1]);
      ws.serverSend({ type: 'commandResult', corr: sent.corr, status: 429 });
      await expect(result).resolves.toBe('rest');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ status: 429, operationId: op });
      t.close();
    }
  );

  const policy = { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 };
  const settings = { unfencedFailAndError: 'within-lease' as const, leaseMarginMs: 0 };
  const prior = () => Object.assign(new Error('not applied'), { status: 429 });

  it.each(['failJob', 'throwJobError'])(
    '%s: an unfenced resend past the lease deadline is not sent',
    async (opId) => {
      const op = vi.fn(async () => 'sent');
      await expect(
        executeJobCommandWithRetry(
          op,
          {
            opId,
            body: { jobKey: '1' },
            settings,
            deadline: Date.now() - 1,
            priorAttempt: prior(),
          },
          policy
        )
      ).rejects.toMatchObject({ status: 429, operationId: opId });
      expect(op).not.toHaveBeenCalled();
    }
  );

  it.each(['failJob', 'throwJobError'])(
    '%s: an unfenced resend of a fenced activation is not sent',
    async (opId) => {
      const op = vi.fn(async () => 'sent');
      await expect(
        executeJobCommandWithRetry(
          op,
          {
            opId,
            body: { jobKey: '1' },
            settings,
            lease: {
              tracked: true,
              deadline: Date.now() + 60_000,
              fenced: () => true,
              mayRetryUnfenced: () => false,
            },
            priorAttempt: prior(),
          },
          policy
        )
      ).rejects.toMatchObject({ status: 429 });
      expect(op).not.toHaveBeenCalled();
    }
  );

  it('within the lease, the resend is sent', async () => {
    const op = vi.fn(async () => 'sent');
    await expect(
      executeJobCommandWithRetry(
        op,
        {
          opId: 'failJob',
          body: { jobKey: '1' },
          settings,
          deadline: Date.now() + 60_000,
          priorAttempt: prior(),
        },
        policy
      )
    ).resolves.toBe('sent');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it.each(['completeJob', 'failJob', 'throwJobError'])(
    '%s: the prior attempt counts against the attempt budget (maxAttempts: 1 sends nothing)',
    async (opId) => {
      const op = vi.fn(async () => 'sent');
      await expect(
        executeJobCommandWithRetry(
          op,
          {
            opId,
            body: { jobKey: '1' },
            settings,
            deadline: Date.now() + 60_000,
            priorAttempt: prior(),
          },
          { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 }
        )
      ).rejects.toMatchObject({ status: 429, attempts: 1 });
      expect(op).not.toHaveBeenCalled();
    }
  );

  it('the resend after a prior attempt waits for the configured backoff', async () => {
    const sleeps: number[] = [];
    const op = vi.fn(async () => 'sent');
    await expect(
      executeJobCommandWithRetry(
        op,
        { opId: 'completeJob', body: { jobKey: '1' }, settings, priorAttempt: prior() },
        { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 },
        {
          random: { next: () => 0.5 },
          clock: { now: () => Date.now(), sleep: async (ms: number) => void sleeps.push(ms) },
        } as any
      )
    ).resolves.toBe('sent');
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
  });
});

describe('upgrade headers are only passed where the runtime accepts them', () => {
  it.each([
    ['a browser Web Worker (importScripts)', { importScripts: () => {} }],
    ['a WorkerGlobalScope', { WorkerGlobalScope: class {} }],
    ['a browser window', { window: {} }],
  ])('%s: the socket is constructed without a headers argument', async (_n, globals) => {
    for (const [k, v] of Object.entries(globals)) vi.stubGlobal(k, v);
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      headers: async () => ({ authorization: 'Bearer x' }),
    });
    void t.connect().catch(() => {});
    const ws = await FakeWebSocket.next();
    expect(ws.init).toBeUndefined();
    t.close();
  });

  it('Node passes the headers', async () => {
    const t = new FalconTransport({
      url: 'ws://nano/falcon',
      WebSocket: FakeWebSocket as any,
      headers: async () => ({ authorization: 'Bearer x' }),
    });
    void t.connect().catch(() => {});
    const ws = await FakeWebSocket.next();
    expect(ws.init).toEqual({ headers: { authorization: 'Bearer x' } });
    t.close();
  });
});

describe('shutdown during the handshake closes the pending socket at once', () => {
  it('closeFalconTransport closes a socket still waiting for welcome', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const c = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'falcon',
      } as any,
      fetch: vi.fn(async () => new Response('{}', { status: 200 })) as any,
    });
    const selection = selectWorkerTransport(c as any);
    const ws = await FakeWebSocket.next();
    closeFalconTransport(c);
    expect(ws.closedWith).toBe(1000);
    await expect(selection).rejects.toThrow();
  });
});

describe('workers outside the Falcon tenant keep their tenant scope', () => {
  const make = (transport: string) =>
    createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://nano:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: transport,
        CAMUNDA_DEFAULT_TENANT_ID: 'tenant-alpha',
      } as any,
      fetch: vi.fn(async () => new Response('{"jobs":[]}', { status: 200 })) as any,
    });

  it('auto: a non-default tenant stays on REST without opening a socket', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const c = make('auto');
    const w = c.createJobWorker({ jobType: 'a', jobHandler: (j: any) => j.complete() } as any);
    await vi.waitFor(() => expect(w.transport).toBe('rest'));
    expect(FakeWebSocket.instances).toHaveLength(0);
    await c.stopAllWorkers?.();
    w.stop();
  });

  it('forced falcon: a non-default tenant fails to start instead of dropping its scope', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const c = make('falcon');
    const errors: unknown[] = [];
    const w = c.createJobWorker({
      jobType: 'a',
      autoStart: false,
      jobHandler: (j: any) => j.complete(),
    } as any);
    (w as any)._log.error = (...a: unknown[]) => errors.push(a);
    w.start();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(String((errors[0] as any[])[1])).toMatch(/tenant-alpha/);
    expect(FakeWebSocket.instances).toHaveLength(0);
    w.stop();
  });
});
