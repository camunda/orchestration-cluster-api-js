import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { classifyJobCommandFailure } from '../src/runtime/jobWorker';

/**
 * Issue #727 — job commands (completeJob / failJob / throwJobError) are not idempotent.
 *
 * 1. They are retried only when the command was demonstrably NOT applied: 429, 503, or a
 *    connection failure before the request was sent. Never on 504/502/500 or a transport
 *    error after sending.
 * 2. When the outcome is unknown, the worker does NOT send a follow-up failJob.
 * 3. A 404 on a job command is logged as a warning and does not trigger failJob.
 *
 * Asserted for every job command (the defect class), not only completion.
 */

type Command = 'complete' | 'fail' | 'error';
const PATHS: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
};

const job = {
  jobKey: '2251799813685249',
  type: 'test-task',
  processInstanceKey: '2251799813685250',
  processDefinitionKey: '2251799813685251',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'task-1',
  elementInstanceKey: '2251799813685252',
  retries: 3,
  deadline: '2099-01-01T00:00:00.000Z',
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
};

type Reply = { status: number } | { throw: () => Error };

function makeServer(command: Command, replies: Reply[]) {
  const counts = { command: 0, failJob: 0 };
  let activated = false;
  const json = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/problem+json' },
    });
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (/\/jobs\/activation\b/.test(url)) {
      const jobs = activated ? [] : [job];
      activated = true;
      return json(200, { jobs });
    }
    if (PATHS[command].test(url)) {
      const r = replies[Math.min(counts.command, replies.length - 1)];
      counts.command++;
      if ('throw' in r) throw r.throw();
      return r.status === 204 ? json(204, null) : json(r.status, { title: 'X', status: r.status });
    }
    if (PATHS.fail.test(url)) {
      counts.failJob++;
      return json(204, null);
    }
    return json(204, null);
  });
  const client = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
    } as any,
    fetch: fetchMock as unknown as typeof fetch,
  });
  return { client, counts };
}

async function runWorker(command: Command, replies: Reply[]) {
  const { client, counts } = makeServer(command, replies);
  let settled = false;
  const worker = client.createJobWorker({
    jobType: 'test-task',
    maxParallelJobs: 1,
    pollIntervalMs: 5,
    jobHandler: async (j) => {
      try {
        if (command === 'complete') return await j.complete();
        if (command === 'fail') return await j.fail({ errorMessage: 'x' });
        return await j.error({ errorCode: 'E' });
      } finally {
        settled = true;
      }
    },
  });
  const deadline = Date.now() + 5000;
  while (!settled && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  // Let the worker's catch/failJob path run to completion.
  await new Promise((r) => setTimeout(r, 50));
  worker.stop();
  return counts;
}

const connErr = (code: string) => () => {
  const e = new TypeError('fetch failed') as any;
  e.cause = Object.assign(new Error(code), { code });
  return e;
};

describe('job commands: retry only when not applied; no failJob after unknown outcome', () => {
  const commands: Command[] = ['complete', 'fail', 'error'];
  for (const command of commands) {
    for (const status of [504, 502, 500]) {
      it(`${command}: ${status} is sent exactly once and no failJob follows`, async () => {
        const counts = await runWorker(command, [{ status }]);
        expect(counts.command).toBe(1);
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }
    it(`${command}: connection reset after send is not retried and no failJob follows`, async () => {
      const counts = await runWorker(command, [{ throw: connErr('ECONNRESET') }]);
      expect(counts.command).toBe(1);
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    it(`${command}: 404 is not retried and no failJob follows`, async () => {
      const counts = await runWorker(command, [{ status: 404 }]);
      expect(counts.command).toBe(1);
      if (command !== 'fail') expect(counts.failJob).toBe(0);
    });
    for (const status of [503, 429]) {
      it(`${command}: ${status} is retried`, async () => {
        const counts = await runWorker(command, [{ status }, { status: 204 }]);
        expect(counts.command).toBe(2);
        if (command !== 'fail') expect(counts.failJob).toBe(0);
      });
    }
    it(`${command}: connection refused (not sent) is retried`, async () => {
      const counts = await runWorker(command, [
        { throw: connErr('ECONNREFUSED') },
        { status: 204 },
      ]);
      expect(counts.command).toBe(2);
    });
  }

  it('flags the thrown error as outcome-unknown for 504 and not for 503', async () => {
    const { client } = makeServer('complete', [{ status: 504 }]);
    const e504: any = await client.completeJob({ jobKey: job.jobKey as any }).catch((e) => e);
    expect(e504.status).toBe(504);
    expect(classifyJobCommandFailure(e504)).toBe('unknown');

    const s2 = makeServer('complete', [{ status: 503 }]);
    const e503: any = await s2.client.completeJob({ jobKey: job.jobKey as any }).catch((e) => e);
    expect(e503.status).toBe(503);
    expect(s2.counts.command).toBe(4);
    expect(classifyJobCommandFailure(e503)).toBeUndefined();
  });
});
