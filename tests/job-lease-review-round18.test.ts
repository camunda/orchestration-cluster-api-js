import { describe, expect, it } from 'vitest';
import { JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';

const job = (k: string) => ({ jobKey: k, type: 'T', deadline: '99999999999999' });

describe('retained tombstone does not hide later dropped history', () => {
  it('a late overlapping activation after a header-cap rejection registers closed', () => {
    const reg = new JobLeaseRegistry({ now: () => 0, limits: { maxHeaders: 2 } });
    // K registered, then its empty header is reclaimed -> tombstone for K.
    const a0 = reg.beginActivation('A');
    reg.release(reg.register(job('K'), a0)!);
    reg.endActivation(a0, 'ok');
    const hold: any[] = [];
    for (const k of ['X', 'Y']) {
      const a = reg.beginActivation('A');
      hold.push(reg.register(job(k), a)!);
      reg.endActivation(a, 'ok');
    }
    expect(reg.stats().tombstones).toBe(1);
    // Late request L is sent now (after K's tombstoned registration).
    const late = reg.beginActivation('A');
    // A newer request delivers K while every header slot is held: capped (dropped history).
    const m = reg.beginActivation('A');
    const capped = reg.register(job('K'), m)!;
    expect(capped.lease).toBe('lost');
    reg.endActivation(m, 'ok');
    // A slot frees; the late request now delivers K. It overlaps the dropped activation.
    reg.release(hold[0]);
    const h = reg.register(job('K'), late)!;
    reg.endActivation(late, 'ok');
    expect(h.lease).toBe('lost');
  });
});
