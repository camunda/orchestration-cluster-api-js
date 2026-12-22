import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import {
  createAuthFacade,
  discardResponseBody,
  getHttpDispatcher,
  getMtlsMaterial,
} from '../src/runtime/auth';
import { detectNano } from '../src/runtime/falcon/selection';
import { node as platformNode } from '../src/runtime/platform/node';
import { wrapFetch } from '../src/runtime/telemetry';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

/**
 * Issue #1037: one undici Agent per client, with an explicit keep-alive and a bound on
 * connections per origin, shared by every worker the client creates.
 */

interface Harness {
  url: string;
  accepted: () => number;
  maxOpen: () => number;
  activations: () => number;
  close: () => Promise<void>;
}

async function startServer(responseDelayMs: number, keepAliveHint = true): Promise<Harness> {
  let accepted = 0;
  let open = 0;
  let maxOpen = 0;
  let activations = 0;
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.includes('/jobs/activation')) activations++;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobs: [] }));
      }, responseDelayMs);
    });
  });
  // 0 disables the server-side idle timeout and omits the `Keep-Alive: timeout=` hint, so the
  // client's own keep-alive timeout alone decides socket reuse.
  server.keepAliveTimeout = keepAliveHint ? 60_000 : 0;
  server.on('connection', (s) => {
    accepted++;
    open++;
    maxOpen = Math.max(maxOpen, open);
    sockets.add(s);
    s.on('close', () => {
      open--;
      sockets.delete(s);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    accepted: () => accepted,
    maxOpen: () => maxOpen,
    activations: () => activations,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

const until = async (cond: () => boolean, timeoutMs = 10_000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('#1037 shared connection pool', () => {
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('hydrates pool defaults (45 s keep-alive, 100 connections) and env overrides', () => {
    expect(hydrateConfig({ env: {} }).config.httpPool).toEqual({
      keepAliveTimeoutMs: 45_000,
      maxConnections: 100,
      overflow: 'BLOCK',
      maxWaitMs: 600_000,
    });
    expect(
      hydrateConfig({
        env: {
          CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: '1000',
          CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: '7',
          CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'FAIL_FAST',
          CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS: '250',
        },
      }).config.httpPool
    ).toEqual({
      keepAliveTimeoutMs: 1000,
      maxConnections: 7,
      overflow: 'FAIL_FAST',
      maxWaitMs: 250,
    });
  });

  it('N workers on one client stay within the connection limit and reuse sockets across poll cycles', async () => {
    const LIMIT = 3;
    const WORKERS = 8;
    harness = await startServer(20);
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: harness.url,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_WORKER_TRANSPORT: 'rest',
        CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: LIMIT,
        CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: 30_000,
        CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
      } as any,
    });
    for (let i = 0; i < WORKERS; i++) {
      client.createJobWorker({
        jobType: `pool-${i}`,
        pollIntervalMs: 5,
        jobTimeoutMs: 10_000,
        maxParallelJobs: 1,
        jobHandler: async (job) => job.complete(),
      });
    }
    try {
      // Several full poll cycles of every worker.
      await until(() => harness!.activations() >= WORKERS * 5);
      const acceptedAfterWarmup = harness.accepted();
      const target = harness.activations() + WORKERS * 5;
      await until(() => harness!.activations() >= target);
      expect(harness.maxOpen()).toBeLessThanOrEqual(LIMIT);
      expect(harness.accepted()).toBeLessThanOrEqual(LIMIT);
      // Idle gaps between polls are far shorter than the keep-alive: no new sockets.
      expect(harness.accepted()).toBe(acceptedAfterWarmup);
    } finally {
      client.stopAllWorkers();
    }
  }, 30_000);
  it('accepts 0 and negative connection limits (unlimited) from config and env', () => {
    for (const v of ['-1', '0', '-100']) {
      expect(
        hydrateConfig({ env: { CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: v } }).config.httpPool
          .maxConnections
      ).toBe(Number(v));
      expect(
        hydrateConfig({ overrides: { CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: Number(v) } as any }).config
          .httpPool.maxConnections
      ).toBe(Number(v));
    }
    const spy = vi.spyOn(platformNode!, 'createDispatcher');
    try {
      const cfg = hydrateConfig({ env: { CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: '-1' } }).config;
      getHttpDispatcher(cfg);
      expect(spy).toHaveBeenCalledWith(undefined, {
        keepAliveTimeoutMs: 45_000,
        connections: null,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('passes the configured keep-alive timeout and connection limit to the Agent', () => {
    const spy = vi.spyOn(platformNode!, 'createDispatcher');
    try {
      const cfg = hydrateConfig({
        env: {
          CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: '12345',
          CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: '4',
        },
      }).config;
      getHttpDispatcher(cfg);
      expect(spy).toHaveBeenCalledWith(undefined, { keepAliveTimeoutMs: 12345, connections: 4 });
    } finally {
      spy.mockRestore();
    }
  });

  it('configure() keeps the client Agent unless pool or TLS settings change', () => {
    const client = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://127.0.0.1:1', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
    });
    const agentOf = () => getHttpDispatcher((client as any)._config);
    const first = agentOf();
    expect(first).toBeDefined();
    client.configure({ config: { CAMUNDA_SDK_LOG_LEVEL: 'debug' } as any });
    expect(agentOf()).toBe(first);
    client.configure({ config: { CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 2 } as any });
    const second = agentOf();
    expect(second).not.toBe(first);
    client.configure({ config: { CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: 1000 } as any });
    expect(agentOf()).not.toBe(second);
  });

  it.each([
    ['CAMUNDA_MTLS_CA_PATH', 'ca'],
    ['CAMUNDA_MTLS_CERT_PATH', 'cert'],
    ['CAMUNDA_MTLS_KEY_PATH', 'key'],
  ] as const)(
    'configure() rereads %s rotated in place instead of carrying the old Agent',
    (_envVar, field) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-1037-'));
      try {
        const files: Record<string, string> = {};
        for (const f of ['ca', 'cert', 'key']) {
          files[f] = path.join(dir, `${f}.pem`);
          fs.writeFileSync(files[f], `old-${f}`);
        }
        const client = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: 'https://127.0.0.1:1',
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_MTLS_CA_PATH: files.ca,
            CAMUNDA_MTLS_CERT_PATH: files.cert,
            CAMUNDA_MTLS_KEY_PATH: files.key,
          } as any,
        });
        const cfg = () => (client as any)._config;
        getHttpDispatcher(cfg());
        expect(getMtlsMaterial(cfg())?.[field]).toBe(`old-${field}`);
        fs.writeFileSync(files[field], `new-${field}`);
        client.configure({ config: { CAMUNDA_SDK_LOG_LEVEL: 'debug' } as any });
        getHttpDispatcher(cfg());
        expect(getMtlsMaterial(cfg())?.[field]).toBe(`new-${field}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('configure() logs a TLS reread failure through the client logger', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-1037-'));
    try {
      const cert = path.join(dir, 'cert.pem');
      const key = path.join(dir, 'key.pem');
      fs.writeFileSync(cert, 'old-cert');
      fs.writeFileSync(key, 'old-key');
      const client = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'https://127.0.0.1:1',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
          CAMUNDA_MTLS_CERT_PATH: cert,
          CAMUNDA_MTLS_KEY_PATH: key,
        } as any,
      });
      getHttpDispatcher((client as any)._config);
      fs.rmSync(cert);
      const events: any[] = [];
      client.configure({
        config: { CAMUNDA_SDK_LOG_LEVEL: 'warn' } as any,
        log: { level: 'warn', transport: (e: any) => events.push(e) },
      } as any);
      expect(JSON.stringify(events)).toContain('Failed to create mTLS dispatcher');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discardResponseBody does not hang when a clone of the body is never read', async () => {
    const res = new Response(
      new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array(1024));
        },
      }),
      { status: 500 }
    );
    res.clone(); // an unread tee() branch
    const t0 = Date.now();
    await discardResponseBody(res);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it.each(['application/octet-stream', 'multipart/form-data; boundary=x'])(
    'silly telemetry releases its unread %s diagnostic clone',
    async (ctype) => {
      const state = { cancelled: false };
      const res = new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(1024));
          },
          cancel() {
            state.cancelled = true;
          },
        }),
        { status: 500, headers: { 'Content-Type': ctype } }
      );
      const logger: any = {
        level: () => 'silly',
        scope: () => logger,
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        silly: () => {},
      };
      const wrapped = wrapFetch(async () => res, { hooks: {}, logger, mirrorToLog: true } as any);
      const out = await wrapped('http://127.0.0.1:1/x');
      await out.body?.cancel();
      expect(state.cancelled).toBe(true);
    }
  );

  /** A non-ok response whose body records whether it was released. */
  function errorResponse(status: number) {
    const state = { cancelled: false };
    const body = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(1024));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { res: new Response(body, { status }), state };
  }

  it('releases the body of a failed OAuth token response before retrying', async () => {
    const { res, state } = errorResponse(500);
    const ok = new Response(JSON.stringify({ access_token: 't', expires_in: 120 }), {
      status: 200,
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(res).mockResolvedValueOnce(ok);
    const { config } = hydrateConfig({
      env: {
        CAMUNDA_AUTH_STRATEGY: 'OAUTH',
        CAMUNDA_CLIENT_ID: 'id',
        CAMUNDA_CLIENT_SECRET: 'secret',
        CAMUNDA_OAUTH_URL: 'http://127.0.0.1:1/token',
        CAMUNDA_OAUTH_RETRY_BASE_DELAY_MS: '1',
      },
    });
    const auth = createAuthFacade(config, { fetch: fetchMock });
    await auth.getAuthHeaders();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(state.cancelled).toBe(true);
  });

  it('releases the body of a failed nano probe response', async () => {
    const { res, state } = errorResponse(404);
    const info = await detectNano('http://127.0.0.1:1', vi.fn().mockResolvedValue(res) as any);
    expect(info).toBeNull();
    expect(state.cancelled).toBe(true);
  });

  it('reuses an idle pooled socket after a gap longer than the old 4 s default', async () => {
    harness = await startServer(0, false);
    const client = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: harness.url,
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: 30_000,
      } as any,
    });
    const call = () => client.getTopology().catch(() => undefined);
    await call();
    expect(harness.accepted()).toBe(1);
    // All requests drained: the pool is idle. undici's default keep-alive (4 s) would close it.
    await new Promise((r) => setTimeout(r, 5_000));
    await call();
    expect(harness.accepted()).toBe(1);
  }, 20_000);
});
