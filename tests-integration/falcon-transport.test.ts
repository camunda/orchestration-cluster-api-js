import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, vitest } from 'vitest';
import { createCamundaClient } from '../dist';

/**
 * Job-worker transport selection against live servers (issue #843).
 *
 * - Camunda 8 (the default integration target): `auto` probes once, finds no
 *   Falcon endpoint and services jobs over REST.
 * - Nano (only when NANO_REST_ADDRESS is set, e.g. http://localhost:8080): jobs
 *   are serviced over REST (`rest`) and over Falcon (`falcon`, and `auto`).
 */

vitest.setConfig({ testTimeout: 30_000 });

async function serviceOneJob(
  config: Record<string, string>
): Promise<{ transport: string; outcome: unknown }> {
  const camunda = createCamundaClient({ config } as any);
  try {
    // Dedicated process and job type: a worker on the shared 'test-job' type
    // would race other integration files (e.g. methods/activateJobs.test.ts,
    // which runs in parallel) for their jobs and make them activate nothing.
    const res = await camunda.deployResourcesFromFiles([
      './tests-integration/fixtures/falcon-it-process.bpmn',
    ]);
    let worker: ReturnType<typeof camunda.createJobWorker> | undefined;
    const handled = new Promise<void>((resolve) => {
      worker = camunda.createJobWorker({
        jobType: 'falcon-it-job',
        maxParallelJobs: 5,
        jobTimeoutMs: 20_000,
        jobHandler: (job) => {
          resolve();
          return job.complete({ serviceTaskOutcome: 'falcon-it' });
        },
      });
    });
    const outcome = await camunda.createProcessInstance({
      processDefinitionKey: res.processes[0].processDefinitionKey,
      variables: { testVar: 3 },
      awaitCompletion: true,
    });
    await handled;
    return { transport: worker?.transport ?? 'missing', outcome };
  } finally {
    camunda.stopAllWorkers();
  }
}

describe.skipIf(!!process.env.NANO_REST_ADDRESS)('Camunda 8', () => {
  it('auto falls back to REST when the server has no Falcon endpoint', async () => {
    const { transport, outcome } = await serviceOneJob({ CAMUNDA_WORKER_TRANSPORT: 'auto' });
    expect(transport).toBe('rest');
    expect(outcome).toMatchObject({ variables: { serviceTaskOutcome: 'falcon-it' } });
  });
});

describe.skipIf(!process.env.NANO_REST_ADDRESS)('Nano', () => {
  const base = { CAMUNDA_REST_ADDRESS: process.env.NANO_REST_ADDRESS ?? '' };
  it.each([
    ['rest', 'rest'],
    ['falcon', 'falcon'],
    ['auto', 'falcon'],
  ])('CAMUNDA_WORKER_TRANSPORT=%s services a job over %s', async (mode, expected) => {
    const { transport, outcome } = await serviceOneJob({
      ...base,
      CAMUNDA_WORKER_TRANSPORT: mode,
    });
    expect(transport).toBe(expected);
    expect(outcome).toMatchObject({ variables: { serviceTaskOutcome: 'falcon-it' } });
  });
});

/**
 * Leased activation over Falcon against a live Nano (issue #1014). A leased job type is served
 * only to leasing workers of that type, so every test deploys its own job type.
 */
describe.skipIf(!process.env.NANO_REST_ADDRESS)('Nano: withLease over Falcon', () => {
  const base = {
    CAMUNDA_REST_ADDRESS: process.env.NANO_REST_ADDRESS ?? '',
    CAMUNDA_WORKER_TRANSPORT: 'falcon',
  };

  /** Deploy the fixture process under a unique job type; returns its definition key and type. */
  async function deployLeased(camunda: ReturnType<typeof createCamundaClient>) {
    const jobType = `falcon-lease-it-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const processId = jobType.replace(/-/g, '_');
    const xml = readFileSync('./tests-integration/fixtures/falcon-it-process.bpmn', 'utf8')
      .replace('type="falcon-it-job"', `type="${jobType}"`)
      .replace(/falcon_it_process/g, processId);
    const dir = mkdtempSync(join(tmpdir(), 'falcon-lease-it-'));
    const file = join(dir, `${processId}.bpmn`);
    writeFileSync(file, xml);
    const res = await camunda.deployResourcesFromFiles([file]);
    return { jobType, processDefinitionKey: res.processes[0].processDefinitionKey };
  }

  const rejectionStatus = (e: any): number | undefined => e?.status ?? e?.response?.status;

  it('leased push, then complete with the token, then success', async () => {
    const camunda = createCamundaClient({ config: base } as any);
    try {
      const { jobType, processDefinitionKey } = await deployLeased(camunda);
      const tokens: unknown[] = [];
      const worker = camunda.createJobWorker({
        jobType,
        withLease: true,
        maxParallelJobs: 1,
        jobTimeoutMs: 20_000,
        jobHandler: (job) => {
          tokens.push(job.jobLeaseToken);
          return job.complete({ serviceTaskOutcome: 'leased' });
        },
      });
      const outcome = await camunda.createProcessInstance({
        processDefinitionKey,
        awaitCompletion: true,
      });
      expect(worker.transport).toBe('falcon');
      expect(tokens).toHaveLength(1);
      expect(typeof tokens[0]).toBe('string');
      expect(outcome).toMatchObject({ variables: { serviceTaskOutcome: 'leased' } });
    } finally {
      camunda.stopAllWorkers();
    }
  });

  it('a stale or forged token is rejected', async () => {
    const camunda = createCamundaClient({ config: base } as any);
    try {
      const { jobType, processDefinitionKey } = await deployLeased(camunda);
      let forged: unknown;
      camunda.createJobWorker({
        jobType,
        withLease: true,
        maxParallelJobs: 1,
        jobTimeoutMs: 20_000,
        jobHandler: async (job) => {
          forged = await camunda
            .completeJob({ jobKey: job.jobKey, jobLeaseToken: 'forged-token', variables: {} })
            .then(
              () => 'accepted',
              (e) => e
            );
          return job.complete({ serviceTaskOutcome: 'genuine' });
        },
      });
      const outcome = await camunda.createProcessInstance({
        processDefinitionKey,
        awaitCompletion: true,
      });
      expect(forged).not.toBe('accepted');
      const status = rejectionStatus(forged);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      expect(outcome).toMatchObject({ variables: { serviceTaskOutcome: 'genuine' } });
    } finally {
      camunda.stopAllWorkers();
    }
  });

  it('after the lease is reclaimed, the superseded activation token fails', async () => {
    const first = createCamundaClient({ config: base } as any);
    const second = createCamundaClient({ config: base } as any);
    try {
      const { jobType, processDefinitionKey } = await deployLeased(first);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      let firstGot!: () => void;
      const firstActivated = new Promise<void>((r) => {
        firstGot = r;
      });
      let staleResult: unknown;
      const tokens: unknown[] = [];
      // The first worker holds its job past the short lock, so the job is re-activated.
      first.createJobWorker({
        jobType,
        withLease: true,
        maxParallelJobs: 1,
        jobTimeoutMs: 1_500,
        jobHandler: async (job) => {
          tokens.push(job.jobLeaseToken);
          firstGot();
          await firstGate;
          staleResult = await job.complete({ serviceTaskOutcome: 'stale' }).then(
            () => 'accepted',
            (e) => e
          );
          return job.ignore();
        },
      });
      const outcome = first.createProcessInstance({ processDefinitionKey, awaitCompletion: true });
      await firstActivated;
      // A second client reclaims the job once the first activation's lock has expired.
      let reclaimed!: () => void;
      const reclaimedP = new Promise<void>((r) => {
        reclaimed = r;
      });
      second.createJobWorker({
        jobType,
        withLease: true,
        maxParallelJobs: 1,
        jobTimeoutMs: 20_000,
        jobHandler: async (job) => {
          tokens.push(job.jobLeaseToken);
          reclaimed();
          releaseFirst();
          // Let the superseded activation try to settle first.
          await new Promise((r) => setTimeout(r, 1_000));
          return job.complete({ serviceTaskOutcome: 'reclaimed' });
        },
      });
      await reclaimedP;
      expect(tokens).toHaveLength(2);
      expect(tokens[0]).not.toBe(tokens[1]);
      await expect(outcome).resolves.toMatchObject({
        variables: { serviceTaskOutcome: 'reclaimed' },
      });
      await vi.waitFor(() => expect(staleResult).toBeDefined(), { timeout: 10_000 });
      expect(staleResult).not.toBe('accepted');
      const status = rejectionStatus(staleResult);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
    } finally {
      first.stopAllWorkers();
      second.stopAllWorkers();
    }
  });
});
