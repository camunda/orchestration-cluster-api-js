import { describe, expect, it } from 'vitest';
import { initiationStep } from '../src/runtime/contractKernel';

const base = { attempt: 1, maxAttempts: 5, baseMs: 10, maxDelayMs: 100 };

describe('initiationStep never retries an unknown outcome of a create call', () => {
  for (const [status, requestSent] of [
    [500, true],
    [502, true],
    [504, true],
    [504, false],
    [0, true],
  ] as const) {
    it(`status ${status} (requestSent=${requestSent}) gives up as outcomeUnknown`, () => {
      const d = initiationStep({ ...base, status, requestSent });
      expect(d.action).toBe('giveUp');
      expect(d.reason).toBe('outcomeUnknown');
    });
  }
  it('retries an unknown outcome only when retryUnknownOutcome is on', () => {
    const d = initiationStep({
      ...base,
      status: 504,
      requestSent: true,
      retryUnknownOutcome: true,
    });
    expect(d.action).toBe('retry');
  });
  it('still gives up on backpressure by default', () => {
    expect(initiationStep({ ...base, status: 503, requestSent: true }).action).toBe('giveUp');
  });
});
