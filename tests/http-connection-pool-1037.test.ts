import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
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

async function startServer(responseDelayMs: number): Promise<Harness> {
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
  server.keepAliveTimeout = 60_000;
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
});
