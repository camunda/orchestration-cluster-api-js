import { describe, expect, it, vitest } from 'vitest';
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
