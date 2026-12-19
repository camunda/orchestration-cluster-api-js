import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { FALCON_LEASE_CAPABILITY } from '../src/runtime/falcon/selection';
import type { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * Issue #1025 — job-lease registry review round 6 (PR #1088). Defect class: lease
 * bookkeeping that is not bound to what the request actually targets — lease metadata
 * re-read from a mutable input during backoff, bare-key status checks re-resolved against a
 * registry swapped in by configure(), and stream frames from the old endpoint delivered with
 * handles of the new endpoint's registry.
 */

function client(fetchImpl: typeof fetch) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://a.example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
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

describe('lease metadata is bound to the original request', () => {
  it('mutating input.jobKey during an updateJob backoff does not move the invalidation', async () => {
    const input: any = { jobKey: '1', changeset: { timeout: 1000 } };
    let calls = 0;
    const seen: string[] = [];
    let pendingAtRetry: string[] = [];
    const c: any = client((async (i: RequestInfo | URL) => {
      seen.push(urlOf(i));
      calls++;
      if (calls === 1) {
        // Mutated after the request was built, during the first attempt.
        input.jobKey = '2';
        return json({ title: 'RESOURCE_EXHAUSTED' }, 503);
      }
      // The in-flight update the second attempt records is key 1's, never key 2's.
      pendingAtRetry = [...(c._leaseRegistry as any)._pending.keys()];
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    const reg: JobLeaseRegistry = c._leaseRegistry;
    await c.updateJob(input).catch(() => {});
    expect(calls).toBe(2);
    expect(seen.every((u) => /\/jobs\/1\b/.test(u))).toBe(true);
    // Every attempt invalidated key 1 (the key the request targets), never key 2.
    expect(pendingAtRetry).toEqual(['1']);
    expect(reg.keyOnlyStatus('2')).toBe('untracked');
  });
});

describe('bare-key status checks stay on the issuing registry', () => {
  const tracked = (c: any) => {
    const a: JobLeaseRegistry = c._leaseRegistry;
    const att = a.beginActivation('t');
    a.register({ jobKey: '9', type: 't', deadline: Date.now() + 600_000 }, att);
    a.endActivation(att, 'ok');
    return a;
  };

  it('a configure() that disposes the issuing registry fences the bare-key command', () => {
    const c = client((async () => new Response(null, { status: 204 })) as typeof fetch);
    tracked(c);
    const lease = c._jobCommandLease({ jobKey: '9' }, undefined);
    expect(lease.tracked).toBe(true);
    expect(lease.fenced()).toBe(false);
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://b.example.com' } });
    // B has never seen key 9; the command still targets A, whose invalidations are gone.
    expect(lease.tracked).toBe(true);
    expect(lease.fenced()).toBe(true);
  });
});

describe('stream deliveries stay bound to the issuing endpoint', () => {
  beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
  afterEach(() => {
    FakeWebSocket.reset();
    vi.unstubAllGlobals();
  });

  it('a frame received after configure() switched the endpoint is never delivered', async () => {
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
    const sub = stream.subscribe({ type: 'a', credits: 1 });
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://other:8080' } });
    ws.serverSend({
      type: 'job',
      job: { jobKey: '1', type: 'a', processInstanceKey: '9', retries: 3 },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(sub.delivered).toBe(0);
    c.stopAllWorkers();
  });
});
