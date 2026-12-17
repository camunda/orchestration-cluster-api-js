import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { getHttpDispatcher } from '../src/runtime/auth';
import { node as platformNode } from '../src/runtime/platform/node';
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
    });
    expect(
      hydrateConfig({
        env: {
          CAMUNDA_SDK_HTTP_KEEP_ALIVE_TIMEOUT_MS: '1000',
          CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: '7',
        },
      }).config.httpPool
    ).toEqual({ keepAliveTimeoutMs: 1000, maxConnections: 7 });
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
