import { describe, expect, it } from 'vitest';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';

// Issue #1098: pending invalidations that cannot retire on their own (unknown-outcome updates
// on jobs never confirmed removed, records without a deadline) must age out, so `pending`
// drains and the `overflow` barrier clears without a configure() reset.
describe('JobLeaseRegistry pending invalidation lifetime', () => {
  const AGE = 60_000;
  function setup() {
    let now = 0;
    const reg = new JobLeaseRegistry({
      now: () => now,
      limits: { maxPending: 10, maxPendingAgeMs: AGE },
    });
    return { reg, advance: (ms: number) => (now += ms) };
  }

  it('uncertain entries age out: pending drains and the overflow barrier clears', () => {
    const { reg, advance } = setup();
    for (let i = 0; i < 14; i++) {
      // Some keys were delivered without a deadline, some never delivered at all.
      if (i % 2 === 0) {
        const a = reg.beginActivation('t');
        reg.register({ jobKey: `${i}`, type: 't' }, a);
        reg.endActivation(a, 'ok');
      }
      const u = reg.beginUpdate(`${i}`);
      reg.endUpdate(u, i % 3 === 0 && i < 10 ? 'ok' : 'unknown');
    }
    expect(reg.stats().pending).toBe(10);
    expect(reg.stats().barrier).toContain('overflow');

    advance(AGE - 1);
    reg.sweepNow();
    expect(reg.stats().pending).toBeGreaterThan(0);
    expect(reg.stats().barrier).toContain('overflow');

    advance(1);
    reg.sweepNow();
    expect(reg.stats().pending).toBe(0);
    expect(reg.stats().barrier).not.toContain('overflow');
  });

  it('activations requested before an aged-out unknown update stay fenced', () => {
    const { reg, advance } = setup();
    const a = reg.beginActivation('t');
    const u = reg.beginUpdate('k');
    reg.endUpdate(u, 'unknown');
    advance(AGE);
    reg.sweepNow();
    const old = reg.register({ jobKey: 'k', type: 't' }, a);
    reg.endActivation(a, 'ok');
    expect(reg.isRetryFenced(old)).toBe(true);

    const b = reg.beginActivation('t');
    const fresh = reg.register({ jobKey: 'k', type: 't', deadline: AGE * 10 }, b);
    reg.endActivation(b, 'ok');
    expect(reg.isRetryFenced(fresh)).toBe(false); // requested after the age-out
  });

  it('an uncertain entry younger than the bound still fences new activations', () => {
    const { reg, advance } = setup();
    reg.endUpdate(reg.beginUpdate('k'), 'unknown');
    advance(AGE / 2);
    reg.sweepNow();
    expect(reg.stats().pending).toBe(1);
    const b = reg.beginActivation('t');
    const h = reg.register({ jobKey: 'k', type: 't', deadline: AGE * 10 }, b);
    reg.endActivation(b, 'ok');
    expect(reg.isRetryFenced(h)).toBe(true);
  });

  // Both activation orderings relative to an unknown-outcome update, with age-out off (default)
  // and on. Off: the fence is kept forever until removal/drain. On: only activations requested
  // after the age-out become retryable.
  describe.each([
    ['off (default)', undefined, true],
    ['on', AGE, false],
  ] as const)('age-out %s', (_name, maxPendingAgeMs, fencedAfter) => {
    function mk() {
      let now = 0;
      const reg = new JobLeaseRegistry({
        now: () => now,
        limits: maxPendingAgeMs === undefined ? {} : { maxPendingAgeMs },
      });
      return { reg, advance: (ms: number) => (now += ms) };
    }

    it('activation requested before the unknown update stays fenced', () => {
      const { reg, advance } = mk();
      const a = reg.beginActivation('t');
      reg.endUpdate(reg.beginUpdate('k'), 'unknown');
      advance(AGE * 100);
      reg.sweepNow();
      const h = reg.register({ jobKey: 'k', type: 't', deadline: AGE * 1000 }, a);
      reg.endActivation(a, 'ok');
      expect(reg.isRetryFenced(h)).toBe(true);
    });

    it('activation requested after the bound is fenced only when age-out is off', () => {
      const { reg, advance } = mk();
      reg.endUpdate(reg.beginUpdate('k'), 'unknown');
      advance(AGE * 100);
      reg.sweepNow();
      expect(reg.stats().pending).toBe(fencedAfter ? 1 : 0);
      const b = reg.beginActivation('t');
      const h = reg.register({ jobKey: 'k', type: 't', deadline: AGE * 1000 }, b);
      reg.endActivation(b, 'ok');
      expect(reg.isRetryFenced(h)).toBe(fencedAfter);
    });

    it('unknown keyless update keeps the overflow barrier only when age-out is off', () => {
      const { reg, advance } = mk();
      reg.endUpdate(reg.beginUpdate(undefined), 'unknown');
      advance(AGE * 100);
      reg.sweepNow();
      const b = reg.beginActivation('t');
      const h = reg.register({ jobKey: 'z', type: 't', deadline: AGE * 1000 }, b);
      reg.endActivation(b, 'ok');
      expect(reg.isRetryFenced(h)).toBe(fencedAfter);
    });
  });
});

describe('review round 3 (issue #1098)', () => {
  it('a confirmed-removed key retires despite records without a deadline (default limits)', () => {
    let now = 0;
    const reg = new JobLeaseRegistry({ now: () => now });
    const a = reg.beginActivation('t');
    reg.register({ jobKey: 'k', type: 't' }, a);
    reg.endActivation(a, 'ok');
    reg.endUpdate(reg.beginUpdate('k'), 'unknown');
    expect(reg.stats().pending).toBe(1);
    reg.confirmRemoved('k');
    expect(reg.stats().pending).toBe(0);
    now += 1;
  });

  it('a confirmed-removed key still waits for an outstanding activation', () => {
    const reg = new JobLeaseRegistry({ now: () => 0 });
    const a = reg.beginActivation('t');
    reg.endUpdate(reg.beginUpdate('k'), 'unknown');
    reg.confirmRemoved('k');
    expect(reg.stats().pending).toBe(1);
    reg.endActivation(a, 'ok');
    expect(reg.stats().pending).toBe(0);
  });

  it('client option jobLeaseMaxPendingAgeMs reaches the registry; invalid values throw', async () => {
    const { createCamundaClient } = await import('../src');
    const mk = (v?: number) =>
      createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://a.example.com',
          CAMUNDA_AUTH_STRATEGY: 'NONE',
        } as any,
        env: {},
        jobLeaseMaxPendingAgeMs: v,
      }) as any;
    expect(mk()._leaseRegistry._limits.maxPendingAgeMs).toBe(Number.POSITIVE_INFINITY);
    expect(mk(5000)._leaseRegistry._limits.maxPendingAgeMs).toBe(5000);
    for (const bad of [0, -1, Number.NaN]) expect(() => mk(bad)).toThrow(TypeError);
  });

  it('configure() validates and applies jobLeaseMaxPendingAgeMs, keeping registry state', async () => {
    const { createCamundaClient } = await import('../src');
    const base = { CAMUNDA_REST_ADDRESS: 'http://a.example.com', CAMUNDA_AUTH_STRATEGY: 'NONE' };
    const c = createCamundaClient({
      config: base as any,
      env: {},
      jobLeaseMaxPendingAgeMs: 5000,
    }) as any;
    const reg = c._leaseRegistry;
    c.configure({ jobLeaseMaxPendingAgeMs: Number.POSITIVE_INFINITY });
    expect(c._leaseRegistry).toBe(reg);
    expect(c._leaseRegistry._limits.maxPendingAgeMs).toBe(Number.POSITIVE_INFINITY);
    c.configure({ jobLeaseMaxPendingAgeMs: 7000 });
    expect(c._leaseRegistry._limits.maxPendingAgeMs).toBe(7000);
    // Omitted leaves the current limit; an address change carries it to the new registry.
    c.configure({ config: { CAMUNDA_REST_ADDRESS: 'http://b.example.com' } as any, env: {} });
    expect(c._leaseRegistry).not.toBe(reg);
    expect(c._leaseRegistry._limits.maxPendingAgeMs).toBe(7000);
    // Invalid values throw and change nothing (validated before any state is committed).
    for (const bad of [0, -1, Number.NaN]) {
      expect(() =>
        c.configure({
          config: { CAMUNDA_REST_ADDRESS: 'http://c.example.com' } as any,
          env: {},
          jobLeaseMaxPendingAgeMs: bad,
        })
      ).toThrow(TypeError);
    }
    expect(c._config.restAddress).toContain('b.example.com');
    expect(c._leaseRegistry._limits.maxPendingAgeMs).toBe(7000);
  });
});
