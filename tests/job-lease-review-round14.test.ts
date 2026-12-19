import { describe, expect, it } from 'vitest';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';

/**
 * Issue #1025 — review round 14 (PR #1088). Defect classes: (1) the header cap is exceeded when
 * every header slot is pinned; (2) empty headers pinned by a pending invalidation are rescanned
 * on every sweep; (3) open push streams keep pending invalidations from retiring.
 */

const job = (k: string, type = 'A') => ({ jobKey: k, type, deadline: 10_000 });

describe('header cap holds when every slot is pinned', () => {
  it('a registration with no header slot is closed and allocates no header', () => {
    const reg = new JobLeaseRegistry({ now: () => 0, limits: { maxHeaders: 2, maxRecords: 2 } });
    const a = reg.beginActivation('A');
    const h1 = reg.register(job('1'), a)!;
    reg.endUpdate(reg.beginUpdate('1'), 'unknown'); // pins key 1
    reg.release(h1);
    for (const k of ['3', '4', '5']) {
      const a2 = reg.beginActivation('A');
      const h = reg.register(job(k), a2);
      reg.endActivation(a2, 'ok');
      expect(h).toBeDefined();
    }
    expect(reg.stats().headers).toBeLessThanOrEqual(2);
    // The uncapped key's history was not kept: bare-key checks fence.
    expect(reg.keyOnlyStatus('5')).toBe('fenced');
    reg.endActivation(a, 'ok');
  });
});

describe('pinned empty headers are not rescanned', () => {
  it('a sweep does not revisit an empty header whose pending entry has not changed', () => {
    const reg = new JobLeaseRegistry({ now: () => 0 });
    const keys = Array.from({ length: 50 }, (_, i) => String(i + 1));
    for (const k of keys) {
      const a = reg.beginActivation('A');
      const h = reg.register(job(k), a)!;
      reg.endActivation(a, 'ok');
      reg.endUpdate(reg.beginUpdate(k), 'unknown');
      reg.release(h);
    }
    let retries = 0;
    const orig = (reg as any)._tryRetire.bind(reg);
    (reg as any)._tryRetire = (k: string) => {
      retries++;
      return orig(k);
    };
    for (let i = 0; i < 100; i++) reg.keyOnlyStatus('1');
    expect(retries).toBe(0);
    // A pending-state change still reclaims the header.
    reg.confirmRemoved('1');
    reg.sweepNow();
    expect(reg.stats().headers).toBe(49);
  });
});

describe('open streams do not hold pending invalidations', () => {
  it('a settled timeout update retires while a stream stays open', () => {
    const reg = new JobLeaseRegistry({ now: () => 0, limits: { maxPending: 4 } });
    const stream = reg.openStream('A');
    for (let i = 1; i <= 10; i++) {
      const k = String(i);
      const h = reg.register(job(k), stream.attempt)!;
      reg.endUpdate(reg.beginUpdate(k), 'ok');
      reg.release(h);
    }
    expect(reg.stats().pending).toBe(0);
    expect(reg.stats().barrier).not.toContain('overflow');
    stream.close();
  });
});
