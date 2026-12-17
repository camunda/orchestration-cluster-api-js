import { describe, expect, it } from 'vitest';
import { BackpressureManager } from '../src/runtime/backpressure';

// Regression for camunda/orchestration-cluster-api-js#970: after a spike drove the gate
// to its floor, a mostly-successful load (occasional 429s between many successes) kept it
// stuck at one permit. Under the Ada http_gate kernel a low-ratio recovery window grows
// the cap and the gate returns to Unlimited.
describe('BackpressureManager — recovery after a spike', () => {
  for (const profile of [
    { name: 'pre-capped (initialMaxConcurrency 16)', config: { initialMaxConcurrency: 16 } },
    { name: 'starts unlimited', config: { initialMaxConcurrency: null } },
  ]) {
    it(`never stays at the floor under a 1-in-20 trickle (${profile.name})`, () => {
      let now = 0;
      const bp = new BackpressureManager({
        now: () => now,
        sleep: async () => {},
        config: profile.config,
      });
      // Spike: back-to-back 429s drive the gate to its floor.
      for (let i = 0; i < 30; i++) {
        now += 10;
        bp.recordBackpressure();
      }
      expect(bp.getState().permitsMax).toBe(1);

      // Steady load: 20 outcomes per second, one of them a 429 (5% < 10% low ratio).
      let maxSeen = 1;
      for (let t = 0; t < 60 * 20; t++) {
        now += 50;
        if (t % 20 === 0) bp.recordBackpressure();
        else bp.recordHealthyHint();
        const s = bp.getState();
        if (s.permitsMax === null) break;
        maxSeen = Math.max(maxSeen, s.permitsMax);
      }
      expect(maxSeen).toBeGreaterThan(1);
      expect(bp.getState().permitsMax).toBeNull(); // back to unlimited
    });
  }
});
