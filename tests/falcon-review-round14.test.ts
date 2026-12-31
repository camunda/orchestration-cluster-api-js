import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/** Falcon review fixes (PR 844, round 14): a failed credit write never escapes slot release. */

describe('slot release tolerates credit-write failures', () => {
  it('logs instead of throwing when grantCredits throws', () => {
    const c = createCamundaClient({
      config: { CAMUNDA_REST_ADDRESS: 'http://a', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
      fetch: (async () => new Response('{"jobs":[]}', { status: 200 })) as any,
    });
    const w: any = c.createJobWorker({
      jobType: 't',
      jobHandler: (j: any) => j.complete(),
      autoStart: false,
    } as any);
    w._falcon = {
      grantCredits: () => {
        throw new Error('socket closed');
      },
    };
    w._falconSub = {};
    expect(w.stopped).toBe(false);
    expect(() => w._releaseSlot()).not.toThrow();
    w._falcon = null;
    w._falconSub = null;
    c.stopAllWorkers();
  });
});
