import { describe, expect, it } from 'vitest';
import { ProviderRedaction } from '../src/runtime/providerRedaction';
import { createRedactor } from '../src/runtime/secretRedaction';

function make(get: () => string[]) {
  return new ProviderRedaction(
    () => createRedactor(get()),
    () => get(),
    () => false
  );
}

describe('#1013: non-string error values are redacted', () => {
  const secret = '987654321';
  const pr = make(() => [secret]);
  const fail = (v: unknown) =>
    pr.wrapFetch(async () => {
      throw v;
    })('https://example.com/x');

  it('a numeric rejection', async () => {
    await expect(fail(987654321)).rejects.not.toBe(987654321);
  });
  it('a bigint rejection', async () => {
    await expect(fail(987654321n)).rejects.not.toBe(987654321n);
  });
  it('a numeric cause', async () => {
    const e = await fail(new TypeError('fetch failed', { cause: 987654321 })).catch((x) => x);
    expect(e.cause).not.toBe(987654321);
  });
  it('a numeric code, keeping non-secret codes', async () => {
    const a: any = new Error('x');
    a.code = 987654321;
    const e = await fail(a).catch((x) => x);
    expect(e.code).not.toBe(987654321);
    const b: any = new Error('x');
    b.code = 42;
    expect((await fail(b).catch((x) => x)).code).toBe(42);
  });
});

describe('#1013: credentials rotated while an error body is pending', () => {
  it('redacts with the union of held and settle-time secrets', async () => {
    let cur = ['abcd-1013-cred-xy'];
    const pr = make(() => cur);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const enc = new TextEncoder();
    const inner = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async pull(c) {
            await gate;
            c.enqueue(enc.encode('echo abcd-1013-cred-xyz-tail'));
            c.close();
          },
        }),
        { status: 500 }
      );
    const res = await pr.wrapFetch(inner)('https://example.com/x');
    cur = ['1013-cred-xyz-tail'];
    release();
    const text = await res.text();
    expect(text).not.toContain('z-tail');
    expect(text).not.toContain('1013-cred');
  });
});
