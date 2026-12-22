import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { ProviderRedaction } from '../src/runtime/providerRedaction';
import { createRedactor } from '../src/runtime/secretRedaction';
import {
  deferSend,
  installSendTracking,
  trackSend,
  wasSignalSent,
} from '../src/runtime/sendTracking';
import { callTimingOf, TransportPool } from '../src/runtime/transportPool';

/** #1071 review round 7: handoff fairness, timing through the client stack, FAIL_FAST OAuth, retry uncertainty. */

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('#1071 capacity handoff', () => {
  it('a call arriving in the same turn as a release never overtakes a queued waiter', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 10_000 });
    await pool.acquire();
    const order: string[] = [];
    const queued = pool.acquire().then(() => order.push('queued'));
    await tick(5);
    // Repeated same-turn arrivals after each release: the queued waiter must win the first.
    pool.release();
    const newcomer = pool.acquire().then(() => order.push('newcomer'));
    await queued;
    expect(order).toEqual(['queued']);
    pool.release();
    await newcomer;
    expect(order).toEqual(['queued', 'newcomer']);
    pool.release();
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('a woken waiter that was cancelled meanwhile hands the slot on', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 10_000 });
    await pool.acquire();
    const ac = new AbortController();
    const a = pool.acquire(ac.signal);
    a.catch(() => {});
    const b = pool.acquire();
    await tick(5);
    ac.abort(new Error('cancelled'));
    await expect(a).rejects.toThrow('cancelled');
    pool.release();
    await b;
    expect(pool.snapshot().inFlight).toBe(1);
    pool.release();
  });
});

describe('#1071 call timing through the client fetch stack', () => {
  it('callTimingOf survives the provider-redaction response rewrap (body and clone)', async () => {
    const pool = new TransportPool({ cap: 2, overflow: 'failFast', maxWaitMs: 0 });
    const pr = new ProviderRedaction(
      () => createRedactor(['s3cret-xyz']),
      () => ['s3cret-xyz'],
      () => false
    );
    const f = pr.wrapFetch(
      pool.wrapFetch(async () => new Response('{"a":1}', { status: 200 }), {
        yieldBeforeReuse: false,
      })
    );
    const res = await f('http://example.com/a');
    expect(callTimingOf(res)).toBeDefined();
    expect(callTimingOf(res.clone())).toBeDefined();
    await res.text();
    const err = await f('http://example.com/b');
    expect(callTimingOf(err)).toBeDefined();
    await err.text();
  });
});

describe('#1071 retry keeps earlier-attempt uncertainty while queued', () => {
  it('a 2xx attempt that failed after its headers stays "sent" when the retry is held back', async () => {
    const interceptors: { req?: any } = {};
    const client = {
      interceptors: {
        request: { use: (fn: any) => (interceptors.req = fn) },
        error: { use: () => {} },
      },
    };
    installSendTracking(client);
    const signal = new AbortController().signal;
    let resume: (() => void) | undefined;
    const inner = async (input: any) => {
      if (resume === undefined && (input as any).__retry) resume = deferSend(input);
      return new Response(null, { status: 200 });
    };
    const f = trackSend(inner as any);
    const r1: any = new Request('http://example.com/a', { method: 'POST' });
    interceptors.req(r1, { signal });
    await f(r1);
    // The retry (the body of the first 2xx failed to read) is held for admission.
    const r2: any = new Request('http://example.com/a', { method: 'POST' });
    r2.__retry = true;
    interceptors.req(r2, { signal });
    let seenWhileQueued: boolean | undefined;
    const inner2 = async (input: any) => {
      const restore = deferSend(input);
      seenWhileQueued = wasSignalSent(signal);
      restore();
      return new Response(null, { status: 200 });
    };
    await trackSend(inner2 as any)(r2);
    expect(seenWhileQueued).toBe(true);
  });
});

describe('#1071 retry after a rejected (4xx) answer', () => {
  it('a retry after a 401 held back for admission is not reported sent', async () => {
    let req: any;
    installSendTracking({
      interceptors: { request: { use: (fn: any) => (req = fn) }, error: { use: () => {} } },
    });
    const signal = new AbortController().signal;
    const r1 = new Request('http://example.com/a', { method: 'POST' });
    req(r1, { signal });
    await trackSend((async () => new Response(null, { status: 401 })) as any)(r1);
    const r2 = new Request('http://example.com/a', { method: 'POST' });
    req(r2, { signal });
    let seen: boolean | undefined;
    await trackSend((async (input: any) => {
      const restore = deferSend(input);
      seen = wasSignalSent(signal);
      restore();
      return new Response(null, { status: 200 });
    }) as any)(r2);
    expect(seen).toBe(false);
  });
});

describe('#1071 FAIL_FAST token request under a saturated pool', () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });

  it('forceAuthRefresh fails at once (one attempt, no retry sleep) when the pool is full', async () => {
    let tokens = 0;
    const held: http.ServerResponse[] = [];
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url?.includes('/token')) {
          tokens++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ access_token: `t${tokens}`, expires_in: 3600, token_type: 'Bearer' })
          );
          return;
        }
        held.push(res);
      });
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: `${base}/v2`,
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_OAUTH_URL: `${base}/token`,
        CAMUNDA_CLIENT_ID: 'cid',
        CAMUNDA_CLIENT_SECRET: 'csec',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 1,
        CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'FAIL_FAST',
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    });
    const first = client.createProcessInstance({ processDefinitionId: 'p' } as any);
    first.catch(() => {});
    const start = Date.now();
    while (held.length === 0) {
      if (Date.now() - start > 5_000) throw new Error('call not held');
      await tick(1);
    }
    const before = tokens;
    const t0 = Date.now();
    const e: any = await client.forceAuthRefresh().catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(tokens).toBe(before);
    expect(String(e?.message)).toMatch(/not admitted/);
    held[0].writeHead(500);
    held[0].end();
    await first.catch(() => {});
  });
});
