import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { installAuthInterceptor } from '../src/runtime/installAuthInterceptor';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';
import { wasPreSendError } from '../src/runtime/sendTracking';

/**
 * Issue #1025 — review round 13 (PR #1088). Defect classes: (1) a refusal raised before fetch
 * without a pre-send tag (custom-auth invalid header); (2) a cancellation before send that
 * still begins an activation (gate wait not cancellable); (3) an unknown gated-retry
 * settlement that raises `lost` without warning the caller.
 */

describe('custom-auth header refusals are pre-send', () => {
  it('an invalid header from authProvider is tagged pre-send', async () => {
    let handler: ((r: Request) => Promise<Request>) | undefined;
    const fake: any = { interceptors: { request: { use: (h: any) => (handler = h) } } };
    installAuthInterceptor(
      fake,
      () => 'CUSTOM',
      async () => ({ 'bad header\n': 'x' }),
      () => true
    );
    const e = await handler!(new Request('http://a.example.com/v2/jobs/activation')).catch(
      (err) => err
    );
    expect(e).toBeInstanceOf(TypeError);
    expect(wasPreSendError(e)).toBe(true);
  });
});

describe('activation gate waits are cancellable', () => {
  it('cancelling activateJobs during the gate wait rejects pre-send and never marks lost', async () => {
    let polls = 0;
    const c: any = createCamundaClient({
      config: {
        CAMUNDA_REST_ADDRESS: 'http://a.example.com',
        CAMUNDA_AUTH_STRATEGY: 'NONE',
        CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
      } as any,
      env: {},
      fetch: (async () => {
        polls++;
        return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
      }) as typeof fetch,
      log: { level: 'silent' },
    } as any);
    const settle = c._leaseRegistry.armSendGate('1', 'A', undefined);
    const p = c.activateJobs({ type: 'A', maxJobsToActivate: 1, timeout: 60_000 });
    const out = p.catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 10));
    p.cancel();
    await out;
    // Opening the gate must not start the cancelled attempt (or read its abort as unknown).
    settle('known');
    await new Promise((r) => setTimeout(r, 20));
    expect(polls).toBe(0);
    expect(c._leaseRegistry._typeFenced('A')).toBe(false);
  });
});

describe('unknown gated-retry settlements warn', () => {
  for (const outcome of ['unknown', 'known'] as const) {
    it(`a ${outcome} settlement ${outcome === 'known' ? 'does not warn' : 'warns'}`, () => {
      const warned: unknown[] = [];
      const reg = new JobLeaseRegistry({
        now: () => 0,
        schedule: () => () => {},
        onGateExpired: (k, t, reason) => warned.push([k, t, reason]),
      });
      reg.armSendGate('7', 'A', undefined)(outcome);
      expect(warned).toEqual(outcome === 'known' ? [] : [['7', 'A', 'unknown']]);
    });
  }
});
