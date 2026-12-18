import { describe, expect, it } from 'vitest';
import { ProviderRedaction } from '../src/runtime/providerRedaction';
import { createRedactor } from '../src/runtime/secretRedaction';

/**
 * #1013: the redaction boundary rewraps every response body (2xx pass-through and the
 * redacted non-2xx body). Both must keep byte-stream semantics so BYOB readers still work.
 */
const SECRET = 'byob-secret-1013';
const pr = new ProviderRedaction(
  () => createRedactor([SECRET]),
  () => [SECRET],
  () => false
);

async function readByob(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = (body as any).getReader({ mode: 'byob' });
  const parts: number[] = [];
  for (;;) {
    const { done, value } = await reader.read(new Uint8Array(4));
    if (done) break;
    parts.push(...value);
  }
  return new TextDecoder().decode(new Uint8Array(parts));
}

describe('#1013: redaction keeps BYOB reader support', () => {
  for (const [status, text, expected] of [
    [200, 'hello world, chunked', 'hello world, chunked'],
    [500, `failed for ${SECRET}`, 'failed for [REDACTED]'],
    [404, '', ''],
  ] as const)
    it(`status ${status}`, async () => {
      const res = await pr.wrapFetch(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                const b = new TextEncoder().encode(text);
                c.enqueue(b.slice(0, 3));
                c.enqueue(new Uint8Array(0));
                c.enqueue(b.slice(3));
                c.close();
              },
            }),
            { status }
          )
      )('https://example.com/x');
      expect(res.status).toBe(status);
      expect(await readByob(res.body as ReadableStream<Uint8Array>)).toBe(expected);
    });
});
