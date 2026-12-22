import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * Issue #1154 (Ada contract camunda/orchestration-cluster-api-ada#124, decision row
 * `transport.pool-rejected-command`): a terminal job command the transport pool rejects
 * locally was never sent. It is retried with the contract backoff while the retry would be
 * sent before the job's lease deadline, then its failure is reported. A user's ordinary
 * request keeps fail-fast semantics.
 */

type Command = 'complete' | 'fail' | 'throw';
const COMMANDS: Command[] = ['complete', 'fail', 'throw'];
const PATH: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  throw: /\/jobs\/\d+\/error$/,
};

let server: http.Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s) {
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, timeoutMs = 5_000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await tick(1);
  }
};

/** Holds process-instance creates (they keep the only pool permit); answers the rest 204. */
async function holdingServer() {
  const held: http.ServerResponse[] = [];
  const seen: string[] = [];
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.url ?? '');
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
  return { base: `http://127.0.0.1:${port}`, held, seen };
}

function makeClient(base: string) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: `${base}/v2`,
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 1,
      CAMUNDA_SDK_HTTP_POOL_OVERFLOW: 'FAIL_FAST',
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 10,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 40,
      CAMUNDA_SDK_VALIDATION: 'none',
    } as any,
  });
}

function send(c: any, command: Command, deadline?: number) {
  const opts = deadline === undefined ? undefined : { jobCommandRetry: { deadline } };
  const jobKey = '2251799813685251';
  return command === 'complete'
    ? c.completeJob({ jobKey }, opts)
    : command === 'fail'
      ? c.failJob({ jobKey, errorMessage: 'x' }, opts)
      : c.throwJobError({ jobKey, errorCode: 'E' }, opts);
}

describe('#1154 job commands rejected by a full transport pool', () => {
  for (const command of COMMANDS) {
    it(`${command}: retried until the pool admits it, before the lease deadline`, async () => {
      const s = await holdingServer();
      const c = makeClient(s.base);
      const hog = c.createProcessInstance({ processDefinitionId: 'p' } as any);
      hog.catch(() => {});
      await until(() => s.held.length === 1);
      const p = send(c, command, Date.now() + 30_000);
      p.catch(() => {});
      // Rejected locally at least once while the permit is held.
      await tick(60);
      expect(s.seen.some((u) => PATH[command].test(u))).toBe(false);
      s.held[0].writeHead(500);
      s.held[0].end();
      await hog.catch(() => {});
      await expect(p).resolves.toBeUndefined();
      expect(s.seen.filter((u) => PATH[command].test(u))).toHaveLength(1);
    });

    it(`${command}: reports the rejection once the next retry would cross the lease deadline`, async () => {
      const s = await holdingServer();
      const c = makeClient(s.base);
      const hog = c.createProcessInstance({ processDefinitionId: 'p' } as any);
      hog.catch(() => {});
      await until(() => s.held.length === 1);
      const start = Date.now();
      const e: any = await send(c, command, start + 150).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'TRANSPORT_POOL_EXHAUSTED' });
      expect(e.outcomeUnknown).not.toBe(true);
      expect(Date.now() - start).toBeLessThan(150 + 100);
      expect(s.seen.some((u) => PATH[command].test(u))).toBe(false);
      s.held[0].writeHead(500);
      s.held[0].end();
      await hog.catch(() => {});
    });

    it(`${command}: no known lease deadline reports the rejection at once`, async () => {
      const s = await holdingServer();
      const c = makeClient(s.base);
      const hog = c.createProcessInstance({ processDefinitionId: 'p' } as any);
      hog.catch(() => {});
      await until(() => s.held.length === 1);
      const e: any = await send(c, command).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: 'TRANSPORT_POOL_EXHAUSTED' });
      expect(s.seen.some((u) => PATH[command].test(u))).toBe(false);
      s.held[0].writeHead(500);
      s.held[0].end();
      await hog.catch(() => {});
    });
  }

  it('an ordinary request keeps fail-fast semantics: the rejection is final', async () => {
    const s = await holdingServer();
    const c = makeClient(s.base);
    const hog = c.createProcessInstance({ processDefinitionId: 'p' } as any);
    hog.catch(() => {});
    await until(() => s.held.length === 1);
    const e: any = await c
      .createProcessInstance({ processDefinitionId: 'q' } as any)
      .catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'TRANSPORT_POOL_EXHAUSTED' });
    expect(s.held).toHaveLength(1);
    s.held[0].writeHead(500);
    s.held[0].end();
    await hog.catch(() => {});
  });
});
