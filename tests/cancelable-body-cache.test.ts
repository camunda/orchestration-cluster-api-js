import { describe, expect, it } from 'vitest';
import { toCancelable } from '../src/runtime/cancelable';

const BODY_CACHE = Symbol.for('@camunda8/orchestration-cluster-api/bodyCache');

describe('toCancelable body cache lifetime (#974)', () => {
  for (const outcome of ['fulfilled', 'rejected'] as const) {
    it(`drops the per-call body cache when the factory is ${outcome}`, async () => {
      let sig: any;
      const p = toCancelable((s) => {
        sig = s;
        expect(sig[BODY_CACHE]).toBeTypeOf('object');
        return outcome === 'fulfilled' ? Promise.resolve(1) : Promise.reject(new Error('x'));
      });
      await p.catch(() => undefined);
      expect(sig[BODY_CACHE]).toBeUndefined();
    });
  }
});
