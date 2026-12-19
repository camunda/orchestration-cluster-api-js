import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { installAuthInterceptor } from '../src/runtime/installAuthInterceptor';
import { wasPreSendError } from '../src/runtime/sendTracking';

/**
 * Issue #1025 — review round 12 (PR #1088). Defect classes: (1) a refusal raised before fetch
 * without a pre-send tag (classified as an unknown outcome); (2) an activation response whose
 * items cannot all be identified treated as a known outcome; (3) an unfenced retry that skips
 * the activation send gate because its key was never seen.
 */

function client(fetchImpl: typeof fetch) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://a.example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
    } as any,
    env: {},
    fetch: fetchImpl,
    log: { level: 'silent' },
  } as any) as any;
}

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

describe('interceptor refusals are pre-send', () => {
  async function refusal(flipAfterLookup: boolean) {
    let handler: ((r: Request) => Promise<Request>) | undefined;
    const fake: any = { interceptors: { request: { use: (h: any) => (handler = h) } } };
    let current = true;
    installAuthInterceptor(
      fake,
      () => 'BEARER',
      async () => {
        if (flipAfterLookup) current = false;
        return { authorization: 'Bearer x' };
      },
      () => current
    );
    if (!flipAfterLookup) current = false;
    return handler!(new Request('http://a.example.com/v2/jobs/activation')).catch((e) => e);
  }
  for (const flip of [false, true]) {
    it(`refusal ${flip ? 'after' : 'before'} the credential lookup is tagged pre-send`, async () => {
      const e = await refusal(flip);
      expect(e).toBeInstanceOf(Error);
      expect(wasPreSendError(e)).toBe(true);
    });
  }
});

describe('activation items that yield no handle keep the outcome unknown', () => {
  const good = {
    jobKey: '1',
    type: 'A',
    processInstanceKey: '2',
    elementInstanceKey: '3',
    variables: {},
    customHeaders: {},
  };
  for (const bad of [{}, { ...good, jobKey: null }, null, 'x']) {
    it(`raises lost for item ${JSON.stringify(bad)} (alongside a valid item)`, async () => {
      const c = client((async () => json({ jobs: [good, bad] })) as typeof fetch);
      await c.activateJobs({ type: 'A', maxJobsToActivate: 2, timeout: 60_000 }).catch(() => {});
      expect(c._leaseRegistry._typeFenced('A')).toBe(true);
    });
  }
  it('all items identified is a known outcome', async () => {
    const c = client((async () => json({ jobs: [good] })) as typeof fetch);
    await c.activateJobs({ type: 'A', maxJobsToActivate: 1, timeout: 60_000 });
    expect(c._leaseRegistry._typeFenced('A')).toBe(false);
  });
});

describe('retries of never-seen keys hold the activation send gate', () => {
  it('a 503 retry of an untracked bare key gates activations while it is in flight', async () => {
    let calls = 0;
    let gatedDuringRetry: boolean | undefined;
    const c = client((async () => {
      calls++;
      if (calls === 1) return json({ title: 'busy' }, 503);
      gatedDuringRetry = c._leaseRegistry.sendGateWait('A') !== undefined;
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    await c.failJob({ jobKey: '987', retries: 1 });
    expect(calls).toBe(2);
    expect(gatedDuringRetry).toBe(true);
    expect(c._leaseRegistry.sendGateWait('A')).toBeUndefined();
  }, 30_000);
});
