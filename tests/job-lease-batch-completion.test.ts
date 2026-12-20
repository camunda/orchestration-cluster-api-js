import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { backgroundSleep, createLiveClock, createTestClock } from '../src/runtime/clock';
import { JOB_LEASE_HANDLE, JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';

/**
 * Issue #1087 — lowering the job-lease batch barrier on confirmed batch completion
 * (docs/design/job-lease-tracking.md §3.2 rule 6, matrix rows S15–S19).
 */

const T = 'type-a';

function newReg() {
  return new JobLeaseRegistry({ now: () => 0 });
}

function activate(reg: JobLeaseRegistry, keys: string[]) {
  const a = reg.beginActivation(T);
  const hs = keys.map((jobKey) => reg.register({ jobKey, type: T, deadline: 60_000 }, a)!);
  reg.endActivation(a, 'ok');
  return hs;
}

function batch(reg: JobLeaseRegistry, key: string) {
  reg.endUpdate(reg.beginBatch(), 'ok', key);
}

const status = (over: Record<string, unknown> = {}) => ({
  batchOperationKey: 'B',
  state: 'COMPLETED',
  endDate: '2026-01-01T00:00:00Z',
  operationsTotalCount: 3,
  operationsCompletedCount: 2,
  operationsFailedCount: 1,
  ...over,
});

describe('JobLeaseRegistry: batch completion (rule 6)', () => {
  it('S15: confirmed completion lowers the barrier; activation requested afterwards is open', () => {
    const reg = newReg();
    batch(reg, 'B');
    expect(reg.observeBatch('B', status())).toBe('lowered');
    expect(reg.stats().barrier).toEqual([]);
    const [h] = activate(reg, ['1']);
    expect(reg.isRetryFenced(h)).toBe(false);
  });

  it('S16: handles registered (or existing) while the barrier was up stay closed after lowering', () => {
    const reg = newReg();
    const [before] = activate(reg, ['1']);
    batch(reg, 'B');
    const [during] = activate(reg, ['2']);
    const outstanding = reg.beginActivation(T);
    reg.observeBatch('B', status());
    // Request sent before lowering, response received after.
    const late = reg.register({ jobKey: '3', type: T, deadline: 60_000 }, outstanding)!;
    reg.endActivation(outstanding, 'ok');
    for (const h of [before, during, late]) expect(reg.isRetryFenced(h)).toBe(true);
    const [fresh] = activate(reg, ['4']);
    expect(reg.isRetryFenced(fresh)).toBe(false);
  });

  it('S17: one batch completing never lowers another batch or overflow reason', () => {
    const reg = newReg();
    batch(reg, 'B1');
    batch(reg, 'B2');
    reg.observeBatch('B1', status());
    const [h1] = activate(reg, ['1']);
    expect(reg.isRetryFenced(h1)).toBe(true);
    reg.observeBatch('B2', status());
    const [h2] = activate(reg, ['2']);
    expect(reg.isRetryFenced(h2)).toBe(false);

    const reg2 = newReg();
    batch(reg2, 'B1');
    reg2.endUpdate(reg2.beginBatch(), 'unknown');
    expect(reg2.observeBatch('B1', status())).toBe('lowered');
    expect(reg2.stats().barrier).toEqual(['batch:unknown']);
    expect(reg2.isRetryFenced(activate(reg2, ['1'])[0])).toBe(true);
  });

  it('S18a/S19: no completion evidence keeps the reason up; CANCELED is sticky', () => {
    const reg = newReg();
    batch(reg, 'B');
    for (const s of [
      status({ state: 'ACTIVE', endDate: null }),
      status({ state: 'SUSPENDED', endDate: null }),
      status({ endDate: null }),
      status({ state: 'PARTIALLY_COMPLETED', operationsCompletedCount: 1 }),
      status({ operationsTotalCount: undefined }),
      null,
      'garbage',
    ]) {
      expect(reg.observeBatch('B', s)).toBe('pending');
    }
    expect(reg.stats().barrier).toEqual(['batch:B']);
    expect(reg.observeBatch('B', status({ state: 'PARTIALLY_COMPLETED' }))).toBe('lowered');

    const reg2 = newReg();
    batch(reg2, 'C');
    expect(reg2.observeBatch('C', status({ state: 'CANCELED' }))).toBe('sticky');
    // A later status (a delayed partition finishing) never lowers it.
    expect(reg2.observeBatch('C', status())).toBe('sticky');
    expect(reg2.stats().barrier).toEqual(['batch:C']);
  });

  it('unknown and overflow batch reasons cannot be lowered by observation', () => {
    const reg = newReg();
    reg.endUpdate(reg.beginBatch(), 'unknown');
    expect(reg.observeBatch('unknown', status())).toBe('sticky');
    expect(reg.observeBatch('overflow', status())).toBe('sticky');
    expect(reg.stats().barrier).toEqual(['batch:unknown']);
  });
});

function client(batchStatuses: unknown[], clock = createTestClock()) {
  const seen: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.push(url);
    const json = (body: unknown, s = 200) =>
      new Response(JSON.stringify(body), {
        status: s,
        headers: { 'content-type': 'application/json' },
      });
    if (/\/jobs\/batch-update/.test(url)) return json({ batchOperationKey: '77' });
    if (/\/batch-operations\/77/.test(url)) {
      const next = batchStatuses.length > 1 ? batchStatuses.shift() : batchStatuses[0];
      return next === 404 ? json({ title: 'nf', status: 404 }, 404) : json(next);
    }
    if (/\/jobs\/activation\b/.test(url)) {
      return json({
        jobs: [
          {
            jobKey: String(seen.length),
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
          },
        ],
      });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
      CAMUNDA_SDK_VALIDATION: 'none',
    } as any,
    env: {},
    fetch: fetchImpl,
    clock,
    log: { level: 'silent' },
  } as any) as any;
  return { c, seen };
}

const body = { type: T, maxJobsToActivate: 1, timeout: 60_000, worker: 'w' };
const flush = async () => {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

describe('CamundaClient polls the batch it created (rule 6)', () => {
  it('lowers the batch reason once polling shows completion; later activations are open', async () => {
    const clock = createTestClock({ autoAdvance: false });
    const { c, seen } = client(
      [404, { ...status(), batchOperationKey: '77', state: 'ACTIVE', endDate: null }, status()],
      clock
    );
    const { jobs: before } = await c.activateJobs(body);
    await c.updateJobsBatchOperation({ filter: {}, changeset: { timeout: 1000 } });
    expect(c._leaseRegistry.stats().barrier).toEqual(['batch:77']);
    for (let i = 0; i < 5 && c._leaseRegistry.stats().barrier.length; i++) {
      await clock.advance(30_000);
      await flush();
    }
    expect(seen.filter((u) => /batch-operations\/77/.test(u)).length).toBe(3);
    expect(c._leaseRegistry.stats().barrier).toEqual([]);
    expect(c._leaseRegistry.isRetryFenced(before[0][JOB_LEASE_HANDLE])).toBe(true);
    const { jobs: after } = await c.activateJobs(body);
    expect(c._leaseRegistry.isRetryFenced(after[0][JOB_LEASE_HANDLE])).toBe(false);
  });

  it('a cancelled batch stops polling and keeps the barrier up', async () => {
    const clock = createTestClock({ autoAdvance: false });
    const { c, seen } = client([status({ state: 'CANCELED' })], clock);
    await c.updateJobsBatchOperation({ filter: {}, changeset: { timeout: 1000 } });
    for (let i = 0; i < 4; i++) {
      await clock.advance(30_000);
      await flush();
    }
    expect(seen.filter((u) => /batch-operations\/77/.test(u)).length).toBe(1);
    expect(c._leaseRegistry.stats().barrier).toEqual(['batch:77']);
  });

  it('configure() to a different address stops polling the old registry', async () => {
    const clock = createTestClock({ autoAdvance: false });
    const { c } = client([{ state: 'ACTIVE' }], clock);
    await c.updateJobsBatchOperation({ filter: {}, changeset: { timeout: 1000 } });
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://other.example.com:8080' } });
    await flush();
    expect(clock.pending).toBe(0);
  });
});

describe('batch polling stays bounded and does not hold the process (rule 6)', () => {
  it('no poller starts for a batch past maxBatches (overflow cannot be lowered)', async () => {
    const clock = createTestClock({ autoAdvance: false });
    const { c, seen } = client([404], clock);
    c._leaseRegistry._limits.maxBatches = 0;
    await c.updateJobsBatchOperation({ filter: {}, changeset: { timeout: 1000 } });
    expect(c._leaseRegistry.stats().barrier).toEqual(['batch:overflow']);
    expect(clock.pending).toBe(0);
    await clock.advance(60_000);
    await flush();
    expect(seen.filter((u) => /batch-operations\//.test(u)).length).toBe(0);
  });

  it('backgroundSleep unrefs live-clock timers and uses an injected clock unchanged', async () => {
    const live = createLiveClock();
    const timers: { hasRef(): boolean }[] = [];
    const orig = globalThis.setTimeout;
    (globalThis as any).setTimeout = (fn: () => void, ms: number) => {
      const t = orig(fn, ms);
      timers.push(t);
      return t;
    };
    try {
      await backgroundSleep(live, 1);
      await live.sleep(1);
    } finally {
      globalThis.setTimeout = orig;
    }
    expect(timers.map((t) => t.hasRef())).toEqual([false, true]);
    const test = createTestClock({ autoAdvance: false });
    const p = backgroundSleep(test, 5);
    expect(test.pending).toBe(1);
    await test.advance(5);
    await p;
  });
});
