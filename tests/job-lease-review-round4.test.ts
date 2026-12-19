import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';

/**
 * Issue #1025 — job-lease registry review round 4 (PR #1088). Defect classes:
 * bookkeeping applied to a registry other than the one that issued the call (configure()
 * swaps the registry mid-call), a settled update restoring uncertainty for a removed job,
 * and header-cap eviction scanning live headers.
 */

const T = 'type-a';
const newReg = (limits: any = {}) => new JobLeaseRegistry({ now: () => 0, limits });

function deferredFetch(onUrl: (url: string) => Promise<Response> | Response) {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return onUrl(url);
  }) as typeof fetch;
}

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

const json = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('lease bookkeeping stays bound to the issuing registry across configure()', () => {
  it('an activation waiting on the send gate is never recorded against the new registry', async () => {
    const c = client(deferredFetch(() => json({ jobs: [] })));
    const a: JobLeaseRegistry = c._leaseRegistry;
    const settle = a.armSendGate('1', T, undefined);
    const p = c.activateJobs({ type: T, maxJobsToActivate: 1, timeout: 60_000, worker: 'w' });
    await new Promise((r) => setTimeout(r, 10));
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://b.example.com' } });
    const b: JobLeaseRegistry = c._leaseRegistry;
    expect(b).not.toBe(a);
    // B gets its own gate; A's caller must not wait on it nor record into B.
    const settleB = b.armSendGate('2', T, undefined);
    settle('known');
    await Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 200))]);
    expect(b.stats().outstanding).toBe(0);
    settleB('known');
    await p.catch(() => {});
    expect(b.stats().outstanding).toBe(0);
    expect(b.stats().lostTypes).toEqual([]);
  });

  it('a timeout-update retry after configure() is not recorded against the new registry', async () => {
    let calls = 0;
    let c: any;
    c = client(
      deferredFetch((url) => {
        if (!/\/jobs\//.test(url)) return json({});
        calls++;
        if (calls === 1) {
          c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://b.example.com' } });
          return json({ title: 'busy' }, 503);
        }
        return new Response(null, { status: 204 });
      })
    );
    await c.updateJob({ jobKey: '7', changeset: { timeout: 1000 } } as any).catch(() => {});
    expect(calls).toBeGreaterThan(0);
    const b: JobLeaseRegistry = c._leaseRegistry;
    expect(b.stats().pending).toBe(0);
    expect(b.keyOnlyStatus('7')).toBe('untracked');
  });

  it('a completion acknowledged after configure() does not clear uncertainty on the new registry', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const c = client(
      deferredFetch(async (url) => {
        if (/\/completion\b/.test(url)) await gate;
        return new Response(null, { status: 204 });
      })
    );
    const p = c.completeJob({ jobKey: '1' } as any);
    await new Promise((r) => setTimeout(r, 10));
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://b.example.com' } });
    const b: JobLeaseRegistry = c._leaseRegistry;
    b.endUpdate(b.beginUpdate('1'), 'unknown');
    release();
    await p;
    expect(b.keyOnlyStatus('1')).toBe('fenced');
  });
});

describe('an update settling after completion cannot restore uncertainty', () => {
  for (const order of ['update settles last', 'completion acknowledged last'] as const) {
    it(`unknown update + confirmed completion (${order}) retires the key`, () => {
      const reg = newReg();
      const u = reg.beginUpdate('1');
      if (order === 'update settles last') {
        reg.confirmRemoved('1');
        reg.endUpdate(u, 'unknown');
      } else {
        reg.endUpdate(u, 'unknown');
        reg.confirmRemoved('1');
      }
      expect(reg.stats().pending).toBe(0);
    });
  }

  it('repeating the ordering does not fill maxPending nor raise the overflow barrier', () => {
    const reg = newReg({ maxPending: 4 });
    for (let i = 0; i < 20; i++) {
      const u = reg.beginUpdate(String(i));
      reg.confirmRemoved(String(i));
      reg.endUpdate(u, 'unknown');
    }
    expect(reg.stats().pending).toBe(0);
    expect(reg.stats().barrier).not.toContain('overflow');
  });
});

describe('header-cap eviction walks only the empty-header index', () => {
  it('registering new keys at a saturated cap never iterates live headers', () => {
    const reg = newReg({ maxHeaders: 50, maxRecords: 50 });
    const a = reg.beginActivation(T);
    for (let i = 0; i < 50; i++) reg.register({ jobKey: String(i), type: T, deadline: 60_000 }, a);
    const headers: Map<string, unknown> = (reg as any)._headers;
    let scans = 0;
    const iter = Map.prototype[Symbol.iterator];
    (headers as any)[Symbol.iterator] = function (this: Map<string, unknown>) {
      scans++;
      return iter.call(this);
    };
    for (let i = 50; i < 100; i++)
      reg.register({ jobKey: String(i), type: T, deadline: 60_000 }, a);
    reg.endActivation(a, 'ok');
    expect(scans).toBe(0);
  });
});
