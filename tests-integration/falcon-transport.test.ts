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

  it('a stale or forged token is rejected over Falcon', async () => {
    const restCompletions: string[] = [];
    const recordingFetch = (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (/\/v2\/jobs\/[^/]+\/completion$/.test(url)) restCompletions.push(url);
      return fetch(input, init);
    };
    const camunda = createCamundaClient({ config: base, fetch: recordingFetch } as any);
    try {
      const { jobType, processDefinitionKey } = await deployLeased(camunda);
      let forged: unknown;
      const worker: any = camunda.createJobWorker({
        jobType,
        withLease: true,
        maxParallelJobs: 1,
        jobTimeoutMs: 20_000,
        jobHandler: async (job) => {
          // Send the forged command through the worker's bound command client, which
          // routes job commands over the Falcon socket (camunda.completeJob() is REST).
          expect(worker.transport).toBe('falcon');
          forged = await worker._commands
            .completeJob({ jobKey: job.jobKey, jobLeaseToken: 'forged-token', variables: {} })
            .then(
              () => 'accepted',
              (e: unknown) => e
            );
          return job.complete({ serviceTaskOutcome: 'genuine' });
        },
      });
      const outcome = await camunda.createProcessInstance({
        processDefinitionKey,
        awaitCompletion: true,
      });
      expect(forged).not.toBe('accepted');
      // Rejected on the Falcon frame itself: no REST completion was sent.
      expect(restCompletions).toHaveLength(0);
      const status = rejectionStatus(forged);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      expect(outcome).toMatchObject({ variables: { serviceTaskOutcome: 'genuine' } });
    } finally {
      camunda.stopAllWorkers();
    }
  });

  it('after a reconnect and lease reclaim, the superseded activation token fails', async () => {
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
      let staleSettled!: () => void;
      const staleDone = new Promise<void>((r) => {
        staleSettled = r;
      });
      const tokens: unknown[] = [];
      // The first worker holds its job past the short lock, so the job is re-activated.
      const firstWorker: any = first.createJobWorker({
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
          staleSettled();
          return job.ignore();
        },
      });
      const outcome = first.createProcessInstance({ processDefinitionKey, awaitCompletion: true });
      await firstActivated;
      // Drop the first worker's socket mid-job and wait for the replacement handshake: the
      // reconnect replays the subscription (with withLease) and the superseded token must
      // still be fenced after the lease is reclaimed.
      const transport = firstWorker._falcon;
      expect(firstWorker.transport).toBe('falcon');
      const oldSocket = transport.ws;
      oldSocket.close(4000, 'integration test: forced disconnect');
      await vi.waitFor(
        () => {
          expect(transport.ws).not.toBe(oldSocket);
          expect(transport.open).toBe(true);
        },
        { timeout: 10_000 }
      );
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
          // The superseded activation settles first, so its rejection proves lease fencing
          // (not a 404 for a job the reclaimed activation already completed).
          await staleDone;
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

/**
 * Low-level job stream with caller-controlled credits against a live Nano (issue #1015). Every
 * test deploys its own job types, so parallel files never compete for its jobs.
 */
describe.skipIf(!process.env.NANO_REST_ADDRESS)('Nano: openJobStream', () => {
  const base = { CAMUNDA_REST_ADDRESS: process.env.NANO_REST_ADDRESS ?? '' };

  async function deployType(camunda: ReturnType<typeof createCamundaClient>, tag: string) {
    const jobType = `falcon-stream-it-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const processId = jobType.replace(/-/g, '_');
    const xml = readFileSync('./tests-integration/fixtures/falcon-it-process.bpmn', 'utf8')
      .replace('type="falcon-it-job"', `type="${jobType}"`)
      .replace(/falcon_it_process/g, processId);
    const dir = mkdtempSync(join(tmpdir(), 'falcon-stream-it-'));
    const file = join(dir, `${processId}.bpmn`);
    writeFileSync(file, xml);
    const res = await camunda.deployResourcesFromFiles([file]);
    return { jobType, processDefinitionKey: res.processes[0].processDefinitionKey };
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('one socket, several subscriptions, a shared caller budget that is never exceeded', async () => {
    const camunda = createCamundaClient({ config: base } as any);
    try {
      const a = await deployType(camunda, 'a');
      const b = await deployType(camunda, 'b');
      const stream = await camunda.openJobStream();
      expect(stream.transport).toBe('falcon');
      // 3 instances of each type are waiting before any credit is granted.
      for (let i = 0; i < 3; i++) {
        await camunda.createProcessInstance({ processDefinitionKey: a.processDefinitionKey });
        await camunda.createProcessInstance({ processDefinitionKey: b.processDefinitionKey });
      }
      const CAPACITY = 2;
      let inFlight = 0;
      let maxInFlight = 0;
      let handled = 0;
      const jobs: any[] = [];
      const onJob = (job: any) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        jobs.push(job);
      };
      const subA = stream.subscribe({ type: a.jobType, timeout: 20_000, onJob });
      const subB = stream.subscribe({ type: b.jobType, timeout: 20_000, onJob });
      // Nothing is pushed without credits.
      await sleep(500);
      expect(jobs).toHaveLength(0);
      // The host spreads its budget: one slot each.
      subA.grant(1);
      subB.grant(1);
      while (handled < 6) {
        await vi.waitFor(() => expect(jobs.length).toBeGreaterThan(0), { timeout: 10_000 });
        const job = jobs.shift();
        await job.complete({});
        inFlight--;
        handled++;
        // The freed slot goes back to the job's own type.
        (job.type === a.jobType ? subA : subB).grant(1);
      }
      expect(maxInFlight).toBeLessThanOrEqual(CAPACITY);
      stream.close();
    } finally {
      camunda.stopAllWorkers();
    }
  });

  it('revoke stops pushes without closing the socket', async () => {
    const camunda = createCamundaClient({ config: base } as any);
    try {
      const a = await deployType(camunda, 'revoke');
      const stream = await camunda.openJobStream();
      const jobs: any[] = [];
      const sub = stream.subscribe({
        type: a.jobType,
        timeout: 20_000,
        onJob: (j) => jobs.push(j),
      });
      sub.grant(5);
      sub.revoke();
      await camunda.createProcessInstance({ processDefinitionKey: a.processDefinitionKey });
      await sleep(1_000);
      expect(jobs).toHaveLength(0);
      expect(stream.isOpen).toBe(true);
      sub.grant(1);
      await vi.waitFor(() => expect(jobs).toHaveLength(1), { timeout: 10_000 });
      await jobs[0].complete({});
      stream.close();
    } finally {
      camunda.stopAllWorkers();
    }
  });

  it('leased jobs: commands are fenced by the lease token', async () => {
    const camunda = createCamundaClient({ config: base } as any);
    try {
      const a = await deployType(camunda, 'lease');
      const stream = await camunda.openJobStream();
      expect(stream.leaseSupported).toBe(true);
      const jobs: any[] = [];
      const sub = stream.subscribe({
        type: a.jobType,
        withLease: true,
        timeout: 20_000,
        credits: 1,
        onJob: (j) => jobs.push(j),
      });
      const outcome = camunda.createProcessInstance({
        processDefinitionKey: a.processDefinitionKey,
        awaitCompletion: true,
      });
      await vi.waitFor(() => expect(jobs).toHaveLength(1), { timeout: 10_000 });
      expect(typeof jobs[0].jobLeaseToken).toBe('string');
      expect(sub.delivered).toBe(1);
      await jobs[0].complete({ serviceTaskOutcome: 'stream-leased' });
      await expect(outcome).resolves.toMatchObject({
        variables: { serviceTaskOutcome: 'stream-leased' },
      });
      stream.close();
    } finally {
      camunda.stopAllWorkers();
    }
  });
});

describe.skipIf(!!process.env.NANO_REST_ADDRESS)('Camunda 8: openJobStream', () => {
  it('reports unavailable when the server offers no Falcon endpoint', async () => {
    const camunda = createCamundaClient();
    const stream = await camunda.openJobStream();
    expect(stream.transport).toBe('unavailable');
    expect(stream.unavailableReason).toBeTruthy();
  });
});
