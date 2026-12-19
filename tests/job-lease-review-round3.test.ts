import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FALCON_LEASE_CAPABILITY } from '../src/runtime/falcon/selection';
import {
  activationOutcome,
  JOB_LEASE_HANDLE,
  JobLeaseRegistry,
  normalizeLeaseAddress,
} from '../src/runtime/jobLeaseRegistry';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1025 — job-lease registry review round 3 (PR #1088). One describe per defect class:
 * endpoint identity, post-send failures classified as unknown, live bare-key tracking, the
 * rule-9 send gate, overlap history across header reclaim, low-level stream wiring, pending
 * cleanup for keys never delivered, and Falcon acknowledgement bookkeeping.
 */

const T = 'type-a';

function manualScheduler() {
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  return {
    timers,
    schedule: (ms: number, fn: () => void) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    fireAll() {
      for (const t of timers.splice(0)) if (!t.cancelled) t.fn();
    },
  };
}

function newReg(opts: { limits?: any; schedule?: any; onGateExpired?: any } = {}) {
  return new JobLeaseRegistry({ now: () => 0, ...opts });
}

describe('endpoint identity: path case is significant, scheme/host case is not', () => {
  it('normalizes scheme and host only', () => {
    expect(normalizeLeaseAddress('HTTPS://Gateway.Example.com/ClusterA/')).toBe(
      'https://gateway.example.com/ClusterA'
    );
    expect(normalizeLeaseAddress('https://gateway/ClusterA')).not.toBe(
      normalizeLeaseAddress('https://gateway/clustera')
    );
    // Linear-time trailing-slash trim on a long run.
    expect(normalizeLeaseAddress(`http://h/x${'/'.repeat(100_000)}`)).toBe('http://h/x');
    // Unparsable: verbatim (case kept).
    expect(normalizeLeaseAddress('Not A Url')).toBe('Not A Url');
  });

  it('configure() to a path differing only in case resets the registry; host case does not', () => {
    const c: any = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://gateway.example.com/ClusterA',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
      } as any,
      env: {},
      log: { level: 'silent' },
    } as any);
    const reg = c._leaseRegistry;
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://GATEWAY.example.com/ClusterA' } });
    expect(c._leaseRegistry).toBe(reg);
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://gateway.example.com/clustera' } });
    expect(c._leaseRegistry).not.toBe(reg);
    expect(reg.disposed).toBe(true);
  });
});

describe('post-send failures are unknown outcomes', () => {
  it('a success status or an untagged error is unknown; only rejections or proven-unsent are not', () => {
    expect(activationOutcome({ status: 200 }, false)).toBe('unknown');
    expect(activationOutcome({ status: 204 }, false)).toBe('unknown');
    expect(activationOutcome(new Error('validation failed'), false)).toBe('unknown');
    expect(activationOutcome({ status: 404 }, false)).toBe('not-applied');
    expect(activationOutcome(new Error('ECONNREFUSED'), true)).toBe('not-applied');
  });

  it('an activation response that fails processing raises lost for its type', async () => {
    const fetchImpl = (async () =>
      new Response('{not json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const c: any = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      } as any,
      env: {},
      fetch: fetchImpl,
      log: { level: 'silent' },
    } as any);
    await c
      .activateJobs({ type: T, maxJobsToActivate: 1, timeout: 60_000, worker: 'w' })
      .catch(() => {});
    expect(c._leaseRegistry.stats().lostTypes).toEqual([T]);
    expect(c._leaseRegistry.stats().outstanding).toBe(0);
  });

  it('a timeout update whose response fails processing leaves the key uncertain', () => {
    // Same classifier for updates: an untagged error is unknown, so the key stays uncertain.
    const reg = newReg();
    const u = reg.beginUpdate('1');
    reg.endUpdate(u, activationOutcome(new Error('validation failed'), false));
    expect(reg.keyOnlyStatus('1')).toBe('fenced');
  });
});

describe('bare-key tracking is resolved at each check', () => {
  it('a key unseen at command start becomes tracked (and fenced) once activated and invalidated', () => {
    const c: any = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' },
      env: {},
      log: { level: 'silent' },
    } as any);
    const lease = c._jobCommandLease({ jobKey: '9' }, undefined);
    expect(lease.tracked).toBe(false);
    const reg: JobLeaseRegistry = c._leaseRegistry;
    const a = reg.beginActivation(T);
    reg.register({ jobKey: '9', type: T, deadline: 60_000 }, a);
    reg.endActivation(a, 'ok');
    reg.endUpdate(reg.beginUpdate('9'), 'ok');
    expect(lease.tracked).toBe(true);
    expect(lease.fenced()).toBe(true);
  });
});

describe('rule 9: per-type activation send gate for unfenced retries', () => {
  it('blocks activation sends of the gated type only; a known outcome releases without loss', async () => {
    const reg = newReg({ schedule: manualScheduler().schedule });
    const settle = reg.armSendGate('1', T, undefined);
    const wait = reg.sendGateWait(T);
    expect(wait).toBeInstanceOf(Promise);
    expect(reg.sendGateWait('other')).toBeUndefined();
    settle('known');
    await wait;
    expect(reg.sendGateWait(T)).toBeUndefined();
    expect(reg.stats().lostTypes).toEqual([]);
  });

  it('an unknown outcome raises lost before release', async () => {
    const reg = newReg({ schedule: manualScheduler().schedule });
    const settle = reg.armSendGate('1', T, undefined);
    let lostAtWake: string[] = [];
    const woke = reg.sendGateWait(T)!.then(() => {
      lostAtWake = reg.stats().lostTypes;
    });
    settle('unknown');
    await woke;
    expect(lostAtWake).toEqual([T]);
  });

  it('the watchdog (cutoff, capped by the bound) expires as unknown; a late settle is ignored', async () => {
    const s = manualScheduler();
    const expired: unknown[] = [];
    const reg = new JobLeaseRegistry({
      now: () => 1000,
      schedule: s.schedule,
      gateWatchdogMs: 30_000,
      onGateExpired: (k, t) => expired.push([k, t]),
    });
    const settle = reg.armSendGate('1', T, 6000);
    expect(s.timers[0].ms).toBe(5000);
    s.fireAll();
    expect(reg.stats().lostTypes).toEqual([T]);
    expect(expired).toEqual([['1', T]]);
    expect(reg.sendGateWait(T)).toBeUndefined();
    settle('known'); // late: no effect
    expect(reg.stats().lostTypes).toEqual([T]);
  });

  it('a stream opened synchronously while its type is gated fails closed (lost)', () => {
    const reg = newReg({ schedule: manualScheduler().schedule });
    reg.armSendGate('1', T, undefined);
    reg.openStream(T);
    expect(reg.stats().lostTypes).toEqual([T]);
  });

  it('an unknown-type gate blocks every type; dispose wakes waiters', async () => {
    const reg = newReg({ schedule: manualScheduler().schedule });
    reg.armSendGate('1', undefined, undefined);
    const w = reg.sendGateWait('anything');
    expect(w).toBeInstanceOf(Promise);
    reg.dispose();
    await w;
  });

  it('a client activateJobs waits while an unfenced retry for its type is in flight', async () => {
    let polls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/\/jobs\/activation\b/.test(url)) polls++;
      return new Response(JSON.stringify({ jobs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const c: any = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://localhost:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' },
      env: {},
      fetch: fetchImpl,
      log: { level: 'silent' },
    } as any);
    const settle = c._leaseRegistry.armSendGate('1', T, undefined);
    const p = c.activateJobs({ type: T, maxJobsToActivate: 1, timeout: 60_000, worker: 'w' });
    await new Promise((r) => setTimeout(r, 20));
    expect(polls).toBe(0);
    settle('known');
    await p;
    expect(polls).toBe(1);
  });
});

describe('overlap history survives header reclaim and the tombstone cap', () => {
  function overlapAfterReclaim(limits: any) {
    const reg = newReg({ limits });
    const a = reg.beginActivation(T); // A sent first
    const b = reg.beginActivation(T); // B overlaps A
    const hb = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, b)!;
    reg.endActivation(b, 'ok');
    reg.release(hb); // e.g. a successful failJob
    reg.sweepNow(); // header reclaimed
    expect(reg.stats().headers).toBe(0);
    const ha = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, a)!;
    reg.endActivation(a, 'ok');
    return { reg, ha };
  }

  it('a late delivery from an overlapping request registers closed after reclaim (tombstone)', () => {
    const { reg, ha } = overlapAfterReclaim({});
    expect(ha.closed).toBe(true);
    expect(reg.isRetryFenced(ha)).toBe(true);
  });

  it('…and after the tombstone cap dropped the history', () => {
    const { reg, ha } = overlapAfterReclaim({ maxTombstones: 0 });
    expect(reg.stats().historyOverflow).toBe(true);
    expect(ha.closed).toBe(true);
  });

  it('…and after cap eviction of empty headers', () => {
    const reg = newReg({ limits: { maxHeaders: 1 } });
    const a = reg.beginActivation(T);
    const b = reg.beginActivation(T);
    const hb = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, b)!;
    reg.endActivation(b, 'ok');
    reg.release(hb);
    // A new key forces the empty header of '1' out under the header cap.
    const c = reg.beginActivation('other');
    reg.register({ jobKey: '2', type: 'other', deadline: 60_000 }, c);
    reg.endActivation(c, 'ok');
    const ha = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, a)!;
    expect(ha.closed).toBe(true);
  });

  it('a non-overlapping later activation after reclaim stays open', () => {
    const reg = newReg();
    const b = reg.beginActivation(T);
    const hb = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, b)!;
    reg.endActivation(b, 'ok');
    reg.release(hb);
    reg.sweepNow();
    const a = reg.beginActivation(T);
    const ha = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, a)!;
    reg.endActivation(a, 'ok');
    expect(ha.closed).toBe(false);
  });
});

describe('pending invalidations for keys never delivered are retired when polls settle', () => {
  it('does not leak pending slots (nor keep the overflow barrier) across settled polls', () => {
    const reg = newReg({ limits: { maxPending: 2 } });
    for (let i = 0; i < 10; i++) {
      const a = reg.beginActivation(T);
      reg.endUpdate(reg.beginUpdate(`k${i}`), 'ok');
      reg.endActivation(a, 'ok'); // delivered nothing
    }
    expect(reg.stats().pending).toBe(0);
    expect(reg.stats().barrier).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Falcon: low-level job streams and acknowledgements.
// ---------------------------------------------------------------------------------------

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function openStream() {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as any).url;
    if (url.endsWith('/v2/topology'))
      return json({
        brokers: [],
        nano: {
          engine: 'nanobpmn',
          falconPath: '/falcon',
          capabilities: [FALCON_LEASE_CAPABILITY],
        },
      });
    return new Response(null, { status: 204 });
  });
  const c: any = createCamundaClient({
    config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
    fetch: fetchMock as any,
    log: { level: 'silent' },
  } as any);
  const opening = c.openJobStream();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', submissionCredits: 0 });
  const stream: any = await bounded(opening, 2000, 'openJobStream');
  return { c, ws, stream };
}

async function nextFrame(ws: FakeWebSocket, type: string, from: number): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const f = ws.sent
      .slice(from)
      .map((x) => JSON.parse(x))
      .find((x) => x.type === type);
    if (f) return f;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no '${type}' frame sent`);
}

describe('client.openJobStream() subscriptions drive the job-lease registry', () => {
  beforeEach(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    FakeWebSocket.reset();
    vi.unstubAllGlobals();
  });

  it('a subscription is outstanding for its life, registers every frame (dropped too), and raises lost on close', async () => {
    const { c, ws, stream } = await openStream();
    const reg: JobLeaseRegistry = c._leaseRegistry;
    // An older REST activation of key 5.
    const a = reg.beginActivation(T);
    const old = reg.register({ jobKey: '5', type: T, deadline: Date.now() + 60_000 }, a)!;
    reg.endActivation(a, 'ok');
    const jobs: any[] = [];
    const sub = stream.subscribe({ type: T, credits: 1, onJob: (j: any) => jobs.push(j) });
    expect(reg.stats().outstanding).toBe(1);
    ws.serverSend({
      type: 'job',
      job: { jobKey: '5', type: T, processInstanceKey: '9', retries: 3 },
    });
    expect(jobs[0][JOB_LEASE_HANDLE]?.registry).toBe(reg);
    expect(reg.isRetryFenced(old)).toBe(true); // superseded by the stream activation
    // A frame over budget is dropped but still registered.
    ws.serverSend({
      type: 'job',
      job: { jobKey: '6', type: T, processInstanceKey: '9', retries: 3 },
    });
    expect(reg.keyOnlyStatus('6')).not.toBe('untracked');
    sub.unsubscribe();
    expect(reg.stats().outstanding).toBe(0);
    expect(reg.stats().lostTypes).toEqual([T]);
    c.stopAllWorkers();
  });

  it('a successful Falcon acknowledgement releases the handle; a completion confirms removal', async () => {
    const { c, ws, stream } = await openStream();
    const reg: JobLeaseRegistry = c._leaseRegistry;
    const jobs: any[] = [];
    stream.subscribe({ type: T, credits: 2, onJob: (j: any) => jobs.push(j) });
    ws.serverSend({
      type: 'job',
      job: { jobKey: '7', type: T, processInstanceKey: '9', retries: 3 },
    });
    ws.serverSend({
      type: 'job',
      job: { jobKey: '8', type: T, processInstanceKey: '9', retries: 3 },
    });
    // An unknown-outcome timeout update left key 7 uncertain.
    reg.endUpdate(reg.beginUpdate('7'), 'unknown');
    expect(reg.stats().pending).toBe(1);
    const before = reg.stats().records;
    let from = ws.sent.length;
    let p = jobs[0].complete({});
    let frame = await nextFrame(ws, 'completeJob', from);
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
    await bounded(p, 2000, 'complete');
    expect(reg.stats().records).toBe(before - 1);
    from = ws.sent.length;
    p = jobs[1].fail({ errorMessage: 'x', retries: 1 });
    frame = await nextFrame(ws, 'failJob', from);
    ws.serverSend({ type: 'commandResult', corr: frame.corr, status: 204 });
    await bounded(p, 2000, 'fail');
    expect(reg.stats().records).toBe(before - 2);
    reg.sweepNow();
    expect(reg.stats().pending).toBe(0); // uncertainty cleared by the confirmed completion
    c.stopAllWorkers();
  });
});
