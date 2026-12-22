import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * Ada contract `activate.empty-pacing`: after an EMPTY activation the worker
 * waits `pollIntervalMs` (default 100 ms) before re-polling; after a batch with
 * jobs it re-polls at once. A 1 ms default let fleets of workers hammer a
 * gateway that answers long-polls early and empty (ephemeral port exhaustion).
 */

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const job = (key: string) => ({
  jobKey: key,
  type: 'pace',
  processInstanceKey: '1',
  processDefinitionKey: '2',
  processDefinitionVersion: 1,
  processDefinitionId: 'p',
  elementId: 'e',
  elementInstanceKey: '3',
  worker: 'w',
  retries: 3,
  deadline: Date.now() + 60_000,
  variables: {},
  customHeaders: {},
  tenantId: '<default>',
  kind: 'BPMN_ELEMENT',
  listenerEventType: 'UNSPECIFIED',
});

function makeClient(handler: (url: string) => Response) {
  const activations: number[] = [];
  const fetchMock = vi.fn(async (input: any) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    if (url.includes('/jobs/activation')) activations.push(Date.now());
    return handler(url);
  });
  const client = createCamundaClient({
    // No transport pool: its real-time reuse yield (#1158) is outside this test's fake clock.
    config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1, CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 0 },
    env: {},
    fetch: fetchMock as any,
  });
  return { client, activations };
}

describe('job worker empty-activation pacing (Ada activate.empty-pacing)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('waits 100 ms by default after an empty activation', async () => {
    const { client, activations } = makeClient(() => jsonResponse({ jobs: [] }));
    const worker = client.createJobWorker({
      jobType: 'pace',
      jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
      maxParallelJobs: 1,
      jobTimeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(activations.length).toBe(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(activations.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(activations.length).toBe(2);
    worker.stop();
  });

  it('caps a stub gateway that always answers empty at ~10 activations/s per worker', async () => {
    const { client, activations } = makeClient(() => jsonResponse({ jobs: [] }));
    const worker = client.createJobWorker({
      jobType: 'pace',
      jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
      maxParallelJobs: 1,
      jobTimeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    worker.stop();
    expect(activations.length).toBeLessThanOrEqual(11);
    expect(activations.length).toBeGreaterThanOrEqual(9);
  });

  it('re-polls at once after a batch with jobs', async () => {
    let n = 0;
    const { client, activations } = makeClient((url) => {
      if (url.includes('/jobs/activation')) {
        n += 1;
        return jsonResponse({ jobs: n === 1 ? [job('11')] : [] });
      }
      return new Response(null, { status: 204 });
    });
    const worker = client.createJobWorker({
      jobType: 'pace',
      jobHandler: async (j: any) => j.complete(),
      maxParallelJobs: 5,
      jobTimeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);
    // Batch with jobs → second poll happens without waiting the 100 ms interval.
    expect(activations.length).toBeGreaterThanOrEqual(2);
    expect(activations[1] - activations[0]).toBeLessThan(100);
    worker.stop();
  });

  it('threaded worker defaults pollIntervalMs to 100 ms', async () => {
    vi.useRealTimers();
    const { client } = makeClient(() => jsonResponse({ jobs: [] }));
    const worker = client.createThreadedJobWorker({
      jobType: 'pace',
      handlerModule: path.join(__dirname, 'fixtures/threaded-handler-complete.js'),
      maxParallelJobs: 1,
      jobTimeoutMs: 1000,
      autoStart: false,
      threadPoolSize: 1,
    });
    try {
      await worker.ready;
      expect((worker as any)._cfg.pollIntervalMs).toBe(100);
    } finally {
      await worker.stopGracefully({ waitUpToMs: 2000 });
      client.stopAllWorkers();
    }
  });
});
