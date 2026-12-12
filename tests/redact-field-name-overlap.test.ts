import { describe, expect, it } from 'vitest';
import { createRedactor, MAX_REDACT_INPUT } from '../src/runtime/secretRedaction';

// A configured value overlapping a sensitive field NAME must not hide the field's value from the
// field-name fallbacks (they run on the original text, before configured values are replaced).
describe('configured value overlapping a client_secret field name', () => {
  const configured = ['client_', 'secret', 'client', '_secret', 'nt_sec'];
  const inputs = [
    '{"client_secret":"UNREGISTERED"}',
    'grant_type=x&client_secret=UNREGISTERED&a=b',
    '{"msg":"{\\"client_secret\\":\\"UNREGISTERED\\"}"}',
    '{"client_secret":"UNREGISTERED', // cut off at the end
  ];
  for (const c of configured) {
    for (const input of inputs) {
      it(`${c} / ${input}`, () => {
        const out = createRedactor([c])(input);
        expect(out).not.toContain('UNREGISTERED');
        expect(out).not.toContain(c);
      });
    }
    it(`${c} / truncated over-cap input`, () => {
      const head = 'x'.repeat(MAX_REDACT_INPUT - 30) + '{"client_secret":"UNREGISTERED';
      const out = createRedactor([c])(head + 'y'.repeat(1000));
      expect(out).not.toContain('UNREGISTERED');
      expect(out).not.toContain(c);
    });
  }
});
