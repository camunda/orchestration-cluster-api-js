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

  it('does not match across line terminators (regex `.` semantics)', () => {
    for (const sep of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      expect(normalizeError({ message: `Invalid response${sep}while sending request` }).name).toBe(
        'NetworkSdkError'
      );
      expect(normalizeError({ message: `ok${sep}Invalid foo request` }).name).toBe(
        'ValidationSdkError'
      );
    }
  });

  it('agrees with the original regex on line-terminator inputs', () => {
    const re = /Invalid .* request/i;
    const samples = [
      'Invalid \n request',
      'x\nInvalid a request\ny',
      'Invalid a\u2028b request',
      'invalid  request',
    ];
    for (const message of samples) {
      expect(normalizeError({ message }).name === 'ValidationSdkError').toBe(re.test(message));
    }
  });
});
