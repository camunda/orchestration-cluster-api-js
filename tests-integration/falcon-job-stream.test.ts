import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vitest } from 'vitest';
import { createCamundaClient } from '../dist';

/**
 * Low-level job streams with caller-controlled credits against live servers (issue #1015).
 *
 * - Camunda 8 (default integration target): `openJobStream()` reports `'unavailable'`.
 * - Nano (only when NANO_REST_ADDRESS is set): one socket, several subscriptions, a shared
 *   caller-granted budget that is never exceeded, revoke stops pushes, and leased commands.
 */

vitest.setConfig({ testTimeout: 60_000 });

type Client = ReturnType<typeof createCamundaClient>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function deployType(camunda: Client, tag: string) {
  const jobType = `job-stream-it-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const processId = jobType.replace(/-/g, '_');
  const xml = readFileSync('./tests-integration/fixtures/falcon-it-process.bpmn', 'utf8')
    .replace('type="falcon-it-job"', `type="${jobType}"`)
    .replace(/falcon_it_process/g, processId);
  const dir = mkdtempSync(join(tmpdir(), 'job-stream-it-'));
  const file = join(dir, `${processId}.bpmn`);
  writeFileSync(file, xml);
  const res = await camunda.deployResourcesFromFiles([file]);
  return { jobType, processDefinitionKey: res.processes[0].processDefinitionKey };
}

describe.skipIf(!!process.env.NANO_REST_ADDRESS)('Camunda 8', () => {
  it('openJobStream reports unavailable (no Falcon endpoint)', async () => {
    const camunda = createCamundaClient();
    const stream = await camunda.openJobStream();
    expect(stream.transport).toBe('unavailable');
    expect(stream.reason).toBeTruthy();
  });
});

describe.skipIf(!process.env.NANO_REST_ADDRESS)('Nano: job streams', () => {
  const config = { CAMUNDA_REST_ADDRESS: process.env.NANO_REST_ADDRESS ?? '' };

  it('shares one caller-granted budget across subscriptions on one socket; revoke stops pushes', async () => {
    const camunda = createCamundaClient({ config } as any);
    const stream = await camunda.openJobStream();
    try {
      expect(stream.transport).toBe('falcon');
      const a = await deployType(camunda, 'a');
      const b = await deployType(camunda, 'b');
      // 3 instances of each type waiting.
      for (const d of [a, b])
        for (let i = 0; i < 3; i++)
          await camunda.createProcessInstance({ processDefinitionKey: d.processDefinitionKey });
      const got: Array<{ type: string; job: any }> = [];
      const subA = stream.subscribe({
        type: a.jobType,
        timeout: 30_000,
        onJob: (job) => got.push({ type: 'a', job }),
      });
      const subB = stream.subscribe({
        type: b.jobType,
        timeout: 30_000,
        onJob: (job) => got.push({ type: 'b', job }),
      });
      await Promise.all([subA.ready, subB.ready]);
      await sleep(1_000);
      expect(got).toHaveLength(0); // zero credits: nothing pushed
      // Global budget 2: one slot each.
      subA.grant(1);
      subB.grant(1);
      await expect.poll(() => got.length, { timeout: 10_000 }).toBe(2);
      await sleep(1_000);
      expect(got).toHaveLength(2); // never beyond the budget, though 4 more jobs wait
      expect(got.map((g) => g.type).sort()).toEqual(['a', 'b']);
      // Revoke 'b' with credits outstanding: no further pushes for it.
      subB.grant(2);
      subB.revoke();
      for (const g of got) await g.job.complete({});
      got.length = 0;
      await sleep(1_500);
      expect(got.filter((g) => g.type === 'b')).toHaveLength(0);
      // 'a' still serves on the same socket.
      subA.grant(1);
      await expect.poll(() => got.length, { timeout: 10_000 }).toBe(1);
      expect(got[0].type).toBe('a');
      await got[0].job.complete({});
    } finally {
      stream.close();
      camunda.stopAllWorkers();
    }
  });

  it('leased subscription: commands carry the token; a forged token is rejected', async () => {
    const camunda = createCamundaClient({ config } as any);
    const stream = await camunda.openJobStream();
    try {
      expect(stream.transport).toBe('falcon');
      if (!stream.leaseSupported) return; // server predates leases
      const d = await deployType(camunda, 'lease');
      const sub = stream.subscribe({ type: d.jobType, withLease: true, credits: 1 });
      const done = camunda.createProcessInstance({
        processDefinitionKey: d.processDefinitionKey,
        awaitCompletion: true,
      });
      const it = sub[Symbol.asyncIterator]();
      const job: any = (await it.next()).value;
      expect(typeof job.jobLeaseToken).toBe('string');
      const forged = await camunda
        .completeJob({
          jobKey: job.jobKey,
          jobLeaseToken: `${job.jobLeaseToken}x`,
          variables: {},
        } as any)
        .then(
          () => 'accepted',
          (e: unknown) => e
        );
      expect(forged).not.toBe('accepted');
      await job.complete({ serviceTaskOutcome: 'stream' });
      expect(await done).toMatchObject({ variables: { serviceTaskOutcome: 'stream' } });
    } finally {
      stream.close();
    }
  });
});
