import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FALCON_LEASE_CAPABILITY } from '../src/runtime/falcon/selection';
import { type JobLeaseRegistry, leaseHandleOf } from '../src/runtime/jobLeaseRegistry';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1025 — job-lease registry review round 7 (PR #1088). Defect class: lease bookkeeping
 * bound to something other than the request / endpoint that actually issued it — caller input
 * re-read after validation or completion awaits, late REST activations of a replaced registry
 * falling back to another registry's bare-key lookup, and stream subscriptions / frames bound
 * to the registry of an endpoint the socket does not talk to.
 */

function client(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://a.example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
      ...extra,
    } as any,
    env: {},
    fetch: fetchImpl,
    log: { level: 'silent' },
  } as any) as any;
}
const urlOf = (i: RequestInfo | URL) =>
  typeof i === 'string' ? i : i instanceof URL ? i.href : i.url;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('lease bookkeeping reads the request snapshot, not the caller input', () => {
  it('updateJob: mutating input.jobKey during request validation does not move the invalidation', async () => {
    const input: any = { jobKey: '1', changeset: { timeout: 1000 } };
    let pending: string[] = [];
    const seen: string[] = [];
    const c: any = client(
      (async (i: RequestInfo | URL) => {
        seen.push(urlOf(i));
        pending = [...(c._leaseRegistry as any)._pending.keys()];
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      { CAMUNDA_SDK_VALIDATION: 'req:strict,res:none' }
    );
    const p = c.updateJob(input);
    // Lands while request validation awaits its schemas.
    input.jobKey = '2';
    await p;
    expect(seen.every((u) => /\/jobs\/1\b/.test(u))).toBe(true);
    expect(pending).toEqual(['1']);
  });

  it('completeJob: mutating input.jobKey in flight confirms removal of the completed job only', async () => {
    const input: any = { jobKey: '1' };
    const c: any = client((async () => {
      input.jobKey = '2';
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    const reg: JobLeaseRegistry = c._leaseRegistry;
    const spy = vi.spyOn(reg, 'confirmRemoved');
    await c.completeJob(input);
    expect(spy.mock.calls.map((a) => a[0])).toEqual(['1']);
  });
});

describe('late REST activations of a replaced registry stay fenced', () => {
  it('jobs delivered after configure() switched the endpoint carry permanently fenced handles', async () => {
    const c: any = client((async () => {
      c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://b.example.com' } });
      return json({
        jobs: [{ jobKey: '7', type: 't', deadline: Date.now() + 600_000, retries: 3 }],
      });
    }) as typeof fetch);
    const a: JobLeaseRegistry = c._leaseRegistry;
    const res = await c.activateJobs({ type: 't', maxJobsToActivate: 1, timeout: 60_000 });
    const b: JobLeaseRegistry = c._leaseRegistry;
    expect(b).not.toBe(a);
    const h = leaseHandleOf(res.jobs[0]);
    expect(h?.registry).toBe(a);
    expect(a.isRetryFenced(h)).toBe(true);
    expect(b.keyOnlyStatus('7')).toBe('untracked');
  });
});

describe('stream subscriptions and frames stay on the issuing registry', () => {
  beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
  afterEach(() => {
    FakeWebSocket.reset();
    vi.unstubAllGlobals();
  });
  const open = async () => {
    const topology = {
      brokers: [],
      nano: { engine: 'nanobpmn', falconPath: '/falcon', capabilities: [FALCON_LEASE_CAPABILITY] },
    };
    const c = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://nano:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
      fetch: (async (i: RequestInfo | URL) =>
        urlOf(i).endsWith('/v2/topology')
          ? json(topology)
          : new Response(null, { status: 204 })) as typeof fetch,
    }) as any;
    const opening = c.openJobStream();
    const ws = await FakeWebSocket.next();
    ws.serverSend({ type: 'welcome', submissionCredits: 0 });
    const stream: any = await bounded(opening, 2000, 'open');
    return { c, ws, stream };
  };

  it('subscribe() after configure() switched the endpoint is rejected', async () => {
    const { c, stream } = await open();
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://other:8080' } });
    expect(() => stream.subscribe({ type: 'a', credits: 1 })).toThrow(/changed/);
    c.stopAllWorkers();
  });

  it('a frame from the old endpoint is never registered in the new registry', async () => {
    const { c, ws, stream } = await open();
    stream.subscribe({ type: 'a', credits: 1 });
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://other:8080' } });
    const b: JobLeaseRegistry = c._leaseRegistry;
    const spy = vi.spyOn(b, 'register');
    ws.serverSend({
      type: 'job',
      job: { jobKey: '1', type: 'a', processInstanceKey: '9', retries: 3 },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(spy).not.toHaveBeenCalled();
    c.stopAllWorkers();
  });
});
