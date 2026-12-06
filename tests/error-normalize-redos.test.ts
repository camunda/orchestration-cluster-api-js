import { describe, expect, it } from 'vitest';
import { normalizeError } from '../src/runtime/errors';

// Regression guard for CodeQL js/polynomial-redos in normalizeError: error
// messages can come from the cluster (server-controlled), so every message
// classification must run in linear time on pathological input.
describe('normalizeError message classification is linear-time', () => {
  const pathological = [
    `Invalid ${' '.repeat(50_000)}`,
    `invalid ${'invalid '.repeat(20_000)}x`,
    `${'Invalid  '.repeat(20_000)}`,
  ];
  for (const message of pathological) {
    it(`completes quickly for a ${message.length}-char adversarial message`, () => {
      const start = performance.now();
      normalizeError({ message });
      expect(performance.now() - start).toBeLessThan(100);
    });
  }

  it('still classifies "Invalid <x> request" as a validation error', () => {
    expect(normalizeError({ message: 'Invalid createProcessInstance request' }).name).toBe(
      'ValidationSdkError'
    );
    expect(normalizeError({ message: 'invalid foo bar REQUEST body' }).name).toBe(
      'ValidationSdkError'
    );
  });
});
