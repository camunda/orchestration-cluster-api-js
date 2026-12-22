import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { callTimingOf, TransportPool } from '../src/runtime/transportPool';

/**
 * Issue #1071: every REST call is admitted through the kernel transport pool
 * (contractKernel.ts §11). Admitted calls never exceed the cap the HTTP pool is sized for,
 * a call over the cap fails fast or waits in the SDK (BLOCK, bounded by maxWaitMs), and each
 * admitted call reports queuedMs / serverMs.
 */

interface Deferred {
  resolve: (r: Response) => void;
  reject: (e: unknown) => void;
}

/** A fetch whose calls stay in flight until the test settles them. */
function heldFetch() {
  const pending: Deferred[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetch = (_i: RequestInfo, _init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      pending.push({
        resolve: (r) => {
          inFlight--;
          resolve(r);
        },
        reject: (e) => {
          inFlight--;
          reject(e);
        },
      });
    });
  return { fetch, pending, peak: () => peak, inFlight: () => inFlight };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, timeoutMs = 5_000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await tick(1);
  }
};
// No body: these tests settle calls without reading a body (a body holds the permit until read).
const ok = () => new Response(null, { status: 200 });

describe('#1071 transport pool admission', () => {
  it('FAIL_FAST: a call over the cap fails at once and never reaches the HTTP library', async () => {
    const pool = new TransportPool({ cap: 2, overflow: 'failFast', maxWaitMs: 0 });
    const h = heldFetch();
    const f = pool.wrapFetch(h.fetch);
    const a = f('http://example.com/a');
    const b = f('http://example.com/b');
    await until(() => h.pending.length === 2);
    await expect(f('http://example.com/c')).rejects.toMatchObject({
      code: 'TRANSPORT_POOL_EXHAUSTED',
      nonRetryable: true,
    });
    expect(h.pending.length).toBe(2);
    for (const p of h.pending) p.resolve(ok());
    await Promise.all([a, b]);
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('BLOCK: a call over the cap waits in the SDK and is sent when a call completes', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 5_000 });
    const h = heldFetch();
    const f = pool.wrapFetch(h.fetch);
    const a = f('http://example.com/a');
    await until(() => h.pending.length === 1);
    const b = f('http://example.com/b');
    await tick(20);
    expect(h.pending.length).toBe(1); // b waits in the kernel, not in the HTTP library
    h.pending[0].resolve(ok());
    await a;
    await until(() => h.pending.length === 2);
    h.pending[1].resolve(ok());
    await b;
    expect(h.peak()).toBe(1);
  });

  it('BLOCK: a waiting call is rejected after maxWaitMs', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 30 });
    const h = heldFetch();
    const f = pool.wrapFetch(h.fetch);
    const a = f('http://example.com/a');
    await until(() => h.pending.length === 1);
    const started = Date.now();
    await expect(f('http://example.com/b')).rejects.toMatchObject({
      code: 'TRANSPORT_POOL_EXHAUSTED',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    h.pending[0].resolve(ok());
    await a;
  });

  it('BLOCK: an aborted waiting call leaves the queue', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 5_000 });
    const h = heldFetch();
    const f = pool.wrapFetch(h.fetch);
    const a = f('http://example.com/a');
    await until(() => h.pending.length === 1);
    const ac = new AbortController();
    const b = f('http://example.com/b', { signal: ac.signal });
    await tick(5);
    ac.abort(new Error('caller gave up'));
    await expect(b).rejects.toThrow('caller gave up');
    h.pending[0].resolve(ok());
    await a;
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('never has more calls in the HTTP library than the cap, under any overflow mode', async () => {
    for (const overflow of ['block', 'failFast'] as const) {
      const pool = new TransportPool({ cap: 4, overflow, maxWaitMs: 5_000 });
      let inFlight = 0;
      let peak = 0;
      const f = pool.wrapFetch(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await tick(Math.floor(Math.random() * 5));
        inFlight--;
        return ok();
      });
      const results = await Promise.allSettled(
        Array.from({ length: 40 }, (_, i) => f(`http://example.com/${i}`))
      );
      expect(peak, overflow).toBeLessThanOrEqual(4);
      if (overflow === 'block') expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(pool.snapshot().inFlight, overflow).toBe(0);
    }
  });

  it('releases the call when the HTTP library throws', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
    const f = pool.wrapFetch(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(f('http://example.com/a')).rejects.toThrow('fetch failed');
    expect(pool.snapshot().inFlight).toBe(0);
    await expect(f('http://example.com/b')).rejects.toThrow('fetch failed');
  });

  it('releases the permit for an unread body that has already ended without content-length', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
    const f = pool.wrapFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.close();
            },
          }),
          { status: 200 }
        )
    );
    const first = await f('http://example.com/a');
    expect(first.headers.get('content-length')).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    const second = await f('http://example.com/b');
    expect(second.status).toBe(200);
  });

  it('reports queuedMs and serverMs for every admitted call', async () => {
    let t = 0;
    const pool = new TransportPool({
      cap: 1,
      overflow: 'failFast',
      maxWaitMs: 0,
      now: () => t,
    });
    const f = pool.wrapFetch(async () => {
      t += 40;
      return ok();
    });
    const res = await f('http://example.com/a');
    expect(callTimingOf(res)).toEqual({ queuedMs: 0, serverMs: 40 });
  });

  it('opens a new connection only when every open one is busy, and counts reconnects', async () => {
    const pool = new TransportPool({ cap: 2, overflow: 'failFast', maxWaitMs: 0 });
    expect(await pool.acquire()).toEqual({ newConnection: true });
    pool.release();
    expect(await pool.acquire()).toEqual({ newConnection: false });
    pool.release();
    pool.connectionClosed();
    expect(await pool.acquire()).toEqual({ newConnection: true });
    expect(pool.snapshot().reconnects).toBe(1);
    pool.release();
  });
});

describe('#1071 client calls go through the transport pool', () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });

  async function start(delayMs: number) {
    let inFlight = 0;
    let peak = 0;
    let sockets = 0;
    server = http.createServer((req, res) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      req.resume();
      req.on('end', () =>
        setTimeout(() => {
          inFlight--;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              processDefinitionId: 'p',
              processDefinitionKey: '2251799813685249',
              processDefinitionVersion: 1,
              processInstanceKey: '2251799813685250',
              tenantId: '<default>',
              variables: {},
              tags: [],
            })
          );
        }, delayMs)
      );
    });
    server.keepAliveTimeout = 60_000;
    server.on('connection', () => sockets++);
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}/v2`,
      peak: () => peak,
      sockets: () => sockets,
    };
  }

  it('initiating calls above the cap wait in the SDK: server in-flight and connections stay within the cap', async () => {
    const h = await start(20);
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: h.url,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 4,
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 24 }, () =>
        client.createProcessInstance({ processDefinitionId: 'p' } as any)
      )
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(h.peak()).toBeLessThanOrEqual(4);
    expect(h.sockets()).toBeLessThanOrEqual(4);
  });

  it('FAIL_FAST raises the calls over the cap', async () => {
    const h = await start(50);
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: h.url,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 2,
        CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'FAIL_FAST',
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        client.createProcessInstance({ processDefinitionId: 'p' } as any)
      )
    );
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(2);
    expect(h.peak()).toBeLessThanOrEqual(2);
  });

  it('#1158 sequential calls through a wrapping fetch reuse one connection', async () => {
    const h = await start(0);
    const client = createCamundaClient({
      fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
      config: {
        CAMUNDA_REST_ADDRESS: h.url,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 4,
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    } as any);
    for (let i = 0; i < 5; i++) {
      await client.createProcessInstance({ processDefinitionId: 'p' } as any);
    }
    expect(h.sockets()).toBe(1);
  });
});

describe('#1071 review: permit lifetime, send boundary, errors and OAuth', () => {
  let server: http.Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    server = undefined;
  });

  it('holds the permit until a delayed body is read, then releases it', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
    let push!: (c: ReadableStreamDefaultController<Uint8Array>) => void;
    const ctl = new Promise<ReadableStreamDefaultController<Uint8Array>>((r) => (push = r));
    const f = pool.wrapFetch(
      async () =>
        new Response(new ReadableStream<Uint8Array>({ start: (c) => push(c) }), { status: 200 })
    );
    const res = await f('http://example.com/a');
    // Headers arrived, body still streaming: the socket is busy, so the permit is held.
    expect(pool.snapshot().inFlight).toBe(1);
    await expect(f('http://example.com/b')).rejects.toMatchObject({
      code: 'TRANSPORT_POOL_EXHAUSTED',
    });
    const c = await ctl;
    c.enqueue(new TextEncoder().encode('{"a":1}'));
    c.close();
    expect(await res.json()).toEqual({ a: 1 });
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('BLOCK wait expires under a pinned injected clock (live elapsed time is enforced)', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 30, now: () => 0 });
    const h = heldFetch();
    const f = pool.wrapFetch(h.fetch);
    const a = f('http://example.com/a');
    await until(() => h.pending.length === 1);
    await expect(f('http://example.com/b')).rejects.toMatchObject({
      code: 'TRANSPORT_POOL_EXHAUSTED',
    });
    h.pending[0].resolve(ok());
    await a;
  });

  it('a call cancelled after its waiter wakes is not sent, even by a fetch that ignores abort', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 5_000 });
    const h = heldFetch();
    const f = pool.wrapFetch(h.fetch);
    const a = f('http://example.com/a');
    await until(() => h.pending.length === 1);
    const ac = new AbortController();
    const b = f('http://example.com/b', { signal: ac.signal });
    await tick(5);
    h.pending[0].resolve(ok());
    await a; // b's waiter is woken; abort lands during the reuse yield
    ac.abort(new Error('cancelled late'));
    await expect(b).rejects.toThrow('cancelled late');
    expect(h.pending.length).toBe(1);
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('keeps the permit while a clone of the body is unread', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
    const f = pool.wrapFetch(async () => new Response('{"a":1}', { status: 200 }));
    const res = await f('http://example.com/a');
    const clone = res.clone();
    expect(pool.snapshot().inFlight).toBe(1);
    expect(await clone.json()).toEqual({ a: 1 });
    expect(await res.json()).toEqual({ a: 1 });
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('releases the permit when the body is cancelled or errors', async () => {
    const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const f = pool.wrapFetch(
      async () =>
        new Response(new ReadableStream<Uint8Array>({ start: (c) => (ctl = c) }), { status: 200 })
    );
    const r1 = await f('http://example.com/a');
    await r1.body?.cancel();
    expect(pool.snapshot().inFlight).toBe(0);
    const r2 = await f('http://example.com/b');
    const read = r2.text();
    ctl.error(new TypeError('socket reset'));
    await expect(read).rejects.toThrow('socket reset');
    expect(pool.snapshot().inFlight).toBe(0);
  });

  it('releases the permit when an unread body fails or aborts after the headers', async () => {
    for (const err of [new TypeError('socket reset'), new DOMException('aborted', 'AbortError')]) {
      const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const f = pool.wrapFetch(
        async () =>
          new Response(new ReadableStream<Uint8Array>({ start: (c) => (ctl = c) }), {
            status: 200,
          })
      );
      const res = await f('http://example.com/a');
      expect(pool.snapshot().inFlight).toBe(1);
      ctl.error(err); // the body is never read
      await until(() => pool.snapshot().inFlight === 0);
      expect(res.bodyUsed).toBe(false);
      await expect(res.text()).rejects.toBeDefined();
    }
  });

  it('rechecks the send guard after admission: a retry whose lease expired while queued is not sent', async () => {
    const { installSendTracking, setSendGuard, trackSend, wasSignalSent } = await import(
      '../src/runtime/sendTracking'
    );
    const { withUserAgent } = await import('../src/runtime/userAgent');
    let reqInterceptor!: (r: unknown, o: unknown) => unknown;
    installSendTracking({
      interceptors: {
        request: { use: (fn: any) => (reqInterceptor = fn) },
        error: { use: () => {} },
      },
    });
    const pool = new TransportPool({ cap: 1, overflow: 'block', maxWaitMs: 5_000 });
    const h = heldFetch();
    const sent: string[] = [];
    const f = trackSend(
      withUserAgent(
        pool.wrapFetch((i, init) => {
          sent.push(i instanceof Request ? i.url : String(i));
          return h.fetch(i, init);
        }) as any,
        () => undefined
      ) as any
    );
    const a = f('http://example.com/a');
    await until(() => h.pending.length === 1);
    const ac = new AbortController();
    const req = new Request('http://example.com/retry', { method: 'POST', body: '{}' });
    reqInterceptor(req, { signal: ac.signal });
    let expired = false;
    const guardErr = new Error('lease expired');
    setSendGuard(ac.signal, () => (expired ? guardErr : undefined));
    const b = f(req);
    await tick(5);
    // Queued, not sent: a cancel now is not outcome-unknown.
    expect(wasSignalSent(ac.signal)).toBe(false);
    expired = true;
    h.pending[0].resolve(ok());
    await a;
    await expect(b).rejects.toBe(guardErr);
    expect(sent).toEqual(['http://example.com/a']);
    expect(wasSignalSent(ac.signal)).toBe(false);
    expect(pool.snapshot().inFlight).toBe(0);
  });

  async function holdingServer() {
    const held: http.ServerResponse[] = [];
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url?.includes('/token')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'tok', expires_in: 3600, token_type: 'Bearer' }));
          return;
        }
        if (req.url?.includes('process-instances')) {
          held.push(res);
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, held };
  }

  for (const overflow of ['BLOCK', 'FAIL_FAST'] as const) {
    it(`OAuth with a one-connection cap authenticates (${overflow}), also after configure()`, async () => {
      const s = await holdingServer();
      const config = {
        CAMUNDA_REST_ADDRESS: `${s.base}/v2`,
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_OAUTH_URL: `${s.base}/token`,
        CAMUNDA_CLIENT_ID: 'cid',
        CAMUNDA_CLIENT_SECRET: 'csec',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 1,
        CAMUNDA_SDK_HTTP_POOL_OVERFLOW: overflow,
        CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS: 2_000,
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any;
      const client = createCamundaClient({ config });
      await client.completeJob({ jobKey: '2251799813685251' } as any);
      client.configure({ config: { ...config } });
      await client.completeJob({ jobKey: '2251799813685252' } as any);
    });
  }

  // Token requests take a pool permit. The call that needs a token fetches it (request
  // interceptor) before it is admitted, and a 401 frees its permit before any refresh, so a
  // token fetch never waits on a permit held by the call that needs the token.
  it('BLOCK, cap 1: token fetch, forced refresh and a refresh after an unread 401 never wait on the caller permit', async () => {
    let tokens = 0;
    let rejectNext = true;
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url?.includes('/token')) {
          tokens++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ access_token: `tok${tokens}`, expires_in: 3600, token_type: 'Bearer' })
          );
          return;
        }
        if (rejectNext) {
          rejectNext = false;
          // A 401 with a body the SDK may not read before it refreshes.
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ title: 'Unauthorized', detail: 'x'.repeat(64 * 1024) }));
          return;
        }
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    // maxWaitMs far above the test timings: a permit wait would show up as a stall.
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: `${base}/v2`,
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_OAUTH_URL: `${base}/token`,
        CAMUNDA_CLIENT_ID: 'cid',
        CAMUNDA_CLIENT_SECRET: 'csec',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 1,
        CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'BLOCK',
        CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS: 60_000,
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    });
    const within = <T>(p: Promise<T>, what: string) =>
      Promise.race([
        p,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${what} stalled`)), 5_000)),
      ]);
    // 1. The first call fetches the token, then gets a 401 with an unread body.
    await within(
      client.completeJob({ jobKey: '2251799813685251' } as any).catch(() => undefined),
      '401 call'
    );
    expect(tokens).toBeGreaterThanOrEqual(1);
    // 2. A forced refresh after the 401 completes: the 401 permit is not held.
    const before = tokens;
    await within(client.forceAuthRefresh(), 'forced refresh');
    expect(tokens).toBe(before + 1);
    // 3. The next call uses the pool normally.
    await within(client.completeJob({ jobKey: '2251799813685252' } as any), 'next call');
  }, 20_000);

  it('FAIL_FAST rejection is a NetworkSdkError carrying the pool code, provably unsent', async () => {
    const { isProvablyUnsent } = await import('../src/runtime/sendTracking');
    const s = await holdingServer();
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: `${s.base}/v2`,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 1,
        CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'FAIL_FAST',
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    });
    const first = client.createProcessInstance({ processDefinitionId: 'p' } as any);
    first.catch(() => {});
    await until(() => s.held.length === 1);
    const e: any = await client.completeJob({ jobKey: '2251799813685251' } as any).catch((x) => x);
    expect(e).toMatchObject({
      name: 'NetworkSdkError',
      code: 'TRANSPORT_POOL_EXHAUSTED',
      nonRetryable: true,
    });
    expect(e.outcomeUnknown).not.toBe(true);
    expect(isProvablyUnsent(e)).toBe(true);
    s.held[0].writeHead(500);
    s.held[0].end();
    await first.catch(() => {});
  });

  it('cancelling a job command queued for admission is not outcome-unknown', async () => {
    const s = await holdingServer();
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: `${s.base}/v2`,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 1,
        CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'BLOCK',
        CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS: 5_000,
        CAMUNDA_SDK_VALIDATION: 'none',
      } as any,
    });
    const first = client.createProcessInstance({ processDefinitionId: 'p' } as any);
    first.catch(() => {});
    await until(() => s.held.length === 1);
    const p = client.completeJob({ jobKey: '2251799813685251' } as any);
    await tick(20);
    p.cancel();
    const e: any = await p.catch((x) => x);
    expect(e?.name).toBe('CancelSdkError');
    expect(e?.outcomeUnknown).not.toBe(true);
    s.held[0].writeHead(500);
    s.held[0].end();
    await first.catch(() => {});
  });
});

describe('#1156 a failed connect attempt takes back the counted connection', () => {
  it('connection refused: openConnections returns to 0 and the next call is a counted reconnect', async () => {
    const { Agent, fetch: ufetch } = await import('undici');
    const { observeDispatcher } = await import('../src/runtime/transportPool');
    // A closed port: listen, take the port, close.
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const closedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    const live = http.createServer((_req, res) => res.end('ok'));
    await new Promise<void>((r) => live.listen(0, '127.0.0.1', r));
    const livePort = (live.address() as AddressInfo).port;

    const pool = new TransportPool({ cap: 1, overflow: 'failFast', maxWaitMs: 0 });
    const agent = new Agent({ connections: pool.connections });
    observeDispatcher(pool, agent);
    try {
      expect(await pool.acquire()).toEqual({ newConnection: true });
      await expect(
        ufetch(`http://127.0.0.1:${closedPort}/`, { dispatcher: agent })
      ).rejects.toThrow();
      pool.release();
      expect(pool.snapshot().openConnections).toBe(0);
      expect(pool.snapshot().lostConnections).toBe(1);

      expect(await pool.acquire()).toEqual({ newConnection: true });
      const res = await ufetch(`http://127.0.0.1:${livePort}/`, { dispatcher: agent });
      await res.text();
      pool.release();
      expect(pool.snapshot().reconnects).toBe(1);
      expect(pool.snapshot().openConnections).toBe(1);
    } finally {
      await agent.close();
      live.closeAllConnections();
      await new Promise<void>((r) => live.close(() => r()));
    }
  });
});
