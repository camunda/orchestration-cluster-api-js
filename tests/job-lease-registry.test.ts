import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import {
  activationOutcome,
  JOB_LEASE_HANDLE,
  JobLeaseRegistry,
  leaseHandleOf,
} from '../src/runtime/jobLeaseRegistry';

/**
 * Issue #1025 — the cluster-scoped job-lease registry (docs/design/job-lease-tracking.md).
 * Unit rows exercise the registry directly; the client rows check that the generated
 * activateJobs / updateJob / updateJobsBatchOperation calls drive it.
 */

const T = 'type-a';

function newReg(now = () => 0, limits = {}) {
  return new JobLeaseRegistry({ now, limits });
}

/** One completed activation request delivering `keys`. */
function activate(reg: JobLeaseRegistry, keys: string[], type = T, deadline = 60_000) {
  const a = reg.beginActivation(type);
  const handles = keys.map((jobKey) => reg.register({ jobKey, type, deadline }, a)!);
  reg.endActivation(a, 'ok');
  return handles;
}

describe('JobLeaseRegistry: supersession and invalidation', () => {
  it('a newer activation of the same key fences the older one only', () => {
    const reg = newReg();
    const [a1, b1] = activate(reg, ['1', '2']);
    expect(reg.isRetryFenced(a1)).toBe(false);
    const [a2] = activate(reg, ['1']);
    expect(reg.isRetryFenced(a1)).toBe(true);
    expect(reg.isRetryFenced(a2)).toBe(false);
    expect(reg.isRetryFenced(b1)).toBe(false);
  });

  it('a timeout update fences every activation known so far, sticky after it settles', () => {
    const reg = newReg();
    const [h] = activate(reg, ['1']);
    const u = reg.beginUpdate('1');
    expect(reg.isRetryFenced(h)).toBe(true);
    reg.endUpdate(u, 'ok');
    expect(reg.isRetryFenced(h)).toBe(true);
  });

  it('an activation registered while an update is in flight is closed', () => {
    const reg = newReg();
    const u = reg.beginUpdate('1');
    const [h] = activate(reg, ['1']);
    reg.endUpdate(u, 'ok');
    expect(reg.isRetryFenced(h)).toBe(true);
  });

  it('an activation requested before the update settled is closed; one requested after is open', () => {
    const reg = newReg();
    const early = reg.beginActivation(T);
    reg.endUpdate(reg.beginUpdate('1'), 'ok');
    const late = reg.beginActivation(T);
    const hEarly = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, early)!;
    reg.endActivation(early, 'ok');
    expect(reg.isRetryFenced(hEarly)).toBe(true);
    const hLate = reg.register({ jobKey: '1', type: T, deadline: 60_000 }, late)!;
    reg.endActivation(late, 'ok');
    // hLate's request overlapped hEarly's receipt window → ordering ambiguous → closed.
    expect(reg.isRetryFenced(hLate)).toBe(true);
    const [fresh] = activate(reg, ['1']);
    expect(reg.isRetryFenced(fresh)).toBe(false);
  });

  it('an unknown-outcome update keeps the key uncertain until a completion confirms removal', () => {
    const reg = newReg();
    reg.endUpdate(reg.beginUpdate('1'), 'unknown');
    const [h] = activate(reg, ['1']);
    expect(reg.isRetryFenced(h)).toBe(true);
    reg.confirmRemoved('1');
    const [h2] = activate(reg, ['1']);
    expect(reg.isRetryFenced(h2)).toBe(false);
  });

  it('a batch timeout update raises the client-wide barrier; a definite rejection lowers it', () => {
    const reg = newReg();
    const [h] = activate(reg, ['1']);
    const b = reg.beginBatch();
    expect(reg.isRetryFenced(h)).toBe(true);
    reg.endUpdate(b, 'not-applied');
    expect(reg.isRetryFenced(h)).toBe(false);
    reg.endUpdate(reg.beginBatch(), 'ok', '99');
    expect(reg.isRetryFenced(h)).toBe(true);
    expect(reg.stats().barrier).toContain('batch:99');
  });
});

describe('JobLeaseRegistry: outstanding activations and loss', () => {
  it('an outstanding activation request fences its job type, not others', () => {
    const reg = newReg();
    const [a] = activate(reg, ['1'], 'a');
    const [b] = activate(reg, ['2'], 'b');
    const poll = reg.beginActivation('a');
    expect(reg.isRetryFenced(a)).toBe(true);
    expect(reg.isRetryFenced(b)).toBe(false);
    reg.endActivation(poll, 'not-applied');
    expect(reg.isRetryFenced(a)).toBe(false);
  });

  it('an activation with an unknown outcome raises a sticky lost reason for its type', () => {
    const reg = newReg();
    const [a] = activate(reg, ['1'], 'a');
    reg.endActivation(reg.beginActivation('a'), 'unknown');
    expect(reg.isRetryFenced(a)).toBe(true);
    expect(reg.stats().lostTypes).toEqual(['a']);
  });

  it('an open push stream fences its type; closing it raises lost', () => {
    const reg = newReg();
    const s = reg.openStream('a');
    const h = reg.register({ jobKey: '1', type: 'a', deadline: 60_000 }, s.attempt)!;
    expect(reg.isRetryFenced(h)).toBe(true);
    s.close();
    expect(reg.isRetryFenced(h)).toBe(true);
    expect(reg.stats().lostTypes).toEqual(['a']);
  });

  it('classifies activation outcomes: 4xx/429/503 and unsent are not applied, others unknown', () => {
    expect(activationOutcome({ status: 400 }, false)).toBe('not-applied');
    expect(activationOutcome({ status: 429 }, false)).toBe('not-applied');
    expect(activationOutcome({ status: 503 }, false)).toBe('not-applied');
    expect(activationOutcome({ status: 504 }, false)).toBe('unknown');
    expect(activationOutcome(new Error('reset'), false)).toBe('unknown');
    expect(activationOutcome(new Error('reset'), true)).toBe('not-applied');
  });
});

describe('JobLeaseRegistry: bare keys, deadlines, memory bounds', () => {
  it('key-only status: never seen, single open activation, superseded, tombstoned', () => {
    const reg = newReg();
    expect(reg.keyOnlyStatus('1')).toBe('untracked');
    const [h] = activate(reg, ['1']);
    activate(reg, ['2']);
    // Per-key count, not the registry-wide generation.
    expect(reg.keyOnlyStatus('1')).toBe('open');
    expect(reg.keyOnlyStatus('2')).toBe('open');
    activate(reg, ['1']);
    expect(reg.keyOnlyStatus('1')).toBe('fenced');
    reg.release(h);
    const [k] = activate(reg, ['3']);
    reg.release(k);
    reg.sweepNow();
    expect(reg.keyOnlyStatus('3')).toBe('fenced');
  });

  it('history overflow closes the never-seen path', () => {
    const reg = newReg(() => 0, { maxTombstones: 1 });
    for (const k of ['1', '2']) reg.release(activate(reg, [k])[0]);
    reg.sweepNow();
    expect(reg.stats().historyOverflow).toBe(true);
    expect(reg.keyOnlyStatus('never-seen')).toBe('fenced');
  });

  it('mayRetryUnfenced requires an open handle with a known deadline outside the margin', () => {
    let t = 0;
    const reg = newReg(() => t);
    const [h] = activate(reg, ['1'], T, 10_000);
    expect(reg.mayRetryUnfenced(h, t, 2_000)).toBe(true);
    t = 8_000;
    expect(reg.mayRetryUnfenced(h, t, 2_000)).toBe(false);
    expect(reg.mayRetryUnfenced(h, 0, Number.NaN)).toBe(false);
    const [noDeadline] = activate(reg, ['2'], T, null as any);
    expect(reg.mayRetryUnfenced(noDeadline, 0, 0)).toBe(false);
    expect(reg.mayRetryUnfenced(undefined, 0, 0)).toBe(false);
  });

  it('expired records are swept and their keys tombstoned', () => {
    let t = 0;
    const reg = newReg(() => t);
    const [h] = activate(reg, ['1'], T, 1_000);
    t = 5_000;
    reg.sweepNow();
    expect(reg.stats().records).toBe(0);
    expect(reg.isRetryFenced(h)).toBe(true);
    expect(reg.keyOnlyStatus('1')).toBe('fenced');
  });

  it('caps records per key and in total (evicted records are fenced)', () => {
    const reg = newReg(() => 0, { maxRecords: 2, maxRecordsPerKey: 2 });
    const hs = ['1', '2', '3'].map((k) => activate(reg, [k])[0]);
    expect(reg.stats().records).toBe(2);
    expect(reg.isRetryFenced(hs[0])).toBe(true);
    expect(reg.isRetryFenced(hs[2])).toBe(false);
  });

  it('registration is idempotent per job object and the handle survives a spread copy', () => {
    const reg = newReg();
    const job = { jobKey: '1', type: T, deadline: 60_000 };
    const a = reg.beginActivation(T);
    const h = reg.register(job, a);
    expect(reg.register(job, a)).toBe(h);
    reg.endActivation(a, 'ok');
    expect(leaseHandleOf({ ...job })).toBe(h);
    expect(reg.isRetryFenced(h)).toBe(false);
  });

  it('a disposed registry fences every handle', () => {
    const reg = newReg();
    const [h] = activate(reg, ['1']);
    reg.dispose();
    expect(reg.isRetryFenced(h)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------
// The client drives the registry.
// ---------------------------------------------------------------------------------------

function client(status: (url: string) => number = () => 204, jobs: any[] = []) {
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/\/jobs\/activation\b/.test(url)) {
      const st = status(url);
      return new Response(JSON.stringify(st === 200 ? { jobs } : { title: 'x', status: st }), {
        status: st,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (/\/jobs\/batch-update/.test(url)) {
      return new Response(
        JSON.stringify({ batchOperationKey: '77', batchOperationType: 'UPDATE_JOB' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(null, { status: status(url) });
  }) as typeof fetch;
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
    } as any,
    env: {},
    fetch: fetchImpl,
    log: { level: 'silent' },
  } as any) as any;
}

const rawJob = (jobKey: string) => ({
  jobKey,
  type: T,
  processInstanceKey: '2',
  processDefinitionKey: '3',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'e',
  elementInstanceKey: '4',
  retries: 3,
  deadline: Date.now() + 60_000,
  variables: {},
  customHeaders: {},
  worker: 'w',
  tenantId: '<default>',
  jobLeaseToken: null,
  kind: 'BPMN_ELEMENT',
  listenerEventType: 'UNSPECIFIED',
  rootProcessInstanceKey: null,
  userTask: null,
  tags: [],
});

describe('CamundaClient drives the job-lease registry', () => {
  const activateBody = { type: T, maxJobsToActivate: 5, timeout: 60_000, worker: 'w' };

  it('activateJobs registers every received job; the job object carries its handle', async () => {
    const c = client(() => 200, [rawJob('1'), rawJob('2')]);
    const { jobs } = await c.activateJobs(activateBody);
    for (const j of jobs) {
      const h = j[JOB_LEASE_HANDLE];
      expect(h?.registry).toBe(c._leaseRegistry);
      expect(c._leaseRegistry.isRetryFenced(h)).toBe(false);
    }
  });

  it('updateJob changing the timeout fences the activation; a retries-only change does not', async () => {
    const c = client(() => 200, [rawJob('1')]);
    const { jobs } = await c.activateJobs(activateBody);
    const h = jobs[0][JOB_LEASE_HANDLE];
    await c.updateJob({ jobKey: '1', changeset: { retries: 2 } });
    expect(c._leaseRegistry.isRetryFenced(h)).toBe(false);
    await c.updateJob({ jobKey: '1', changeset: { timeout: 1000 } });
    expect(c._leaseRegistry.isRetryFenced(h)).toBe(true);
  });

  it('a batch timeout update raises the barrier for every activation on the client', async () => {
    const c = client(() => 200, [rawJob('1')]);
    const { jobs } = await c.activateJobs(activateBody);
    await c.updateJobsBatchOperation({
      filter: { type: 'other' },
      changeset: { timeout: 1000 },
    } as any);
    expect(c._leaseRegistry.isRetryFenced(jobs[0][JOB_LEASE_HANDLE])).toBe(true);
  });

  it('an activation answered 500 raises lost for its type; 400 does not', async () => {
    const c = client((u) => (/activation/.test(u) ? 500 : 204));
    await c.activateJobs(activateBody).catch(() => {});
    expect(c._leaseRegistry.stats().lostTypes).toEqual([T]);
    const c2 = client((u) => (/activation/.test(u) ? 400 : 204));
    await c2.activateJobs(activateBody).catch(() => {});
    expect(c2._leaseRegistry.stats().lostTypes).toEqual([]);
    expect(c2._leaseRegistry.stats().outstanding).toBe(0);
  });

  it('a completed job is released; configure() keeps the registry unless the address changes', async () => {
    const c = client(() => 200, [rawJob('1')]);
    const { jobs } = await c.activateJobs(activateBody);
    const reg = c._leaseRegistry;
    c.configure({ log: { level: 'silent' } });
    expect(c._leaseRegistry).toBe(reg);
    await jobs[0].complete();
    expect(reg.stats().records).toBe(0);
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://other.example.com:8080' } });
    expect(c._leaseRegistry).not.toBe(reg);
    expect(reg.disposed).toBe(true);
  });
});
