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
});
