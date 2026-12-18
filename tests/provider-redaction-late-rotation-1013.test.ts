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

describe('#1013: successful bodies and URL-only calls', () => {
  it('redacts a credential-bearing error from a 200 body stream, keeping bytes', async () => {
    const pr = make(() => ['s3cr3t-200-body']);
    const enc = new TextEncoder();
    let n = 0;
    const inner = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (n++ === 0) c.enqueue(enc.encode('ok-bytes'));
            else c.error(new TypeError('x', { cause: new Error('leak s3cr3t-200-body') }));
          },
        }),
        { status: 200 }
      );
    const res = await pr.wrapFetch(inner)('https://example.com/x');
    expect(res.status).toBe(200);
    const rd = res.body!.getReader();
    expect(new TextDecoder().decode((await rd.read()).value)).toBe('ok-bytes');
    const e = await rd.read().catch((x) => x);
    expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain('s3cr3t');
    expect(String(e.cause?.message ?? '')).not.toContain('s3cr3t');
  });
  it('keeps send-time secrets for a URL-only call when a hook rotates them', async () => {
    let cur = ['old-key-1013-url'];
    const pr = make(() => cur);
    const inner = pr.wrapFetch(async () => {
      throw new Error('tls failed: old-key-1013-url');
    });
    const outer = pr.captureFetch((input: any, init?: any) => {
      cur = ['new-key-1013-url'];
      return inner(input, init);
    });
    const e = await outer('https://example.com/x').catch((x) => x);
    expect(String(e.message)).not.toContain('old-key');
  });
});

describe('#1013: placeholders never reveal a marker-like secret', () => {
  const secrets = ['[REDACTED]', '987654321'];
  const pr = make(() => secrets);
  const fail = (v: unknown) =>
    pr.wrapFetch(async () => {
      throw v;
    })('https://example.com/x');
  const leaks = (v: unknown) => /\[REDACTED\]|987654321/.test(String(v));

  it('a numeric rejection', async () => {
    expect(leaks(await fail(987654321).catch((x) => x))).toBe(false);
  });
  it('a bigint rejection', async () => {
    expect(leaks(await fail(987654321n).catch((x) => x))).toBe(false);
  });
  it('a numeric cause', async () => {
    const e = await fail(new TypeError('fetch failed', { cause: 987654321 })).catch((x) => x);
    expect(leaks(e.cause)).toBe(false);
  });
  it('a numeric JSON error body', async () => {
    const res = await pr.wrapFetch(
      async () => new Response('{"detail":987654321}', { status: 500 })
    )('https://example.com/x');
    expect(leaks(await res.text())).toBe(false);
  });
});

describe('#1013: non-array `errors` on an error is redacted', () => {
  const secret = 's3cr3t-value-xyz';
  const pr = make(() => [secret]);
  for (const errors of [secret, { inner: secret }, [secret]])
    it(`transport failure with errors=${JSON.stringify(errors)}`, async () => {
      const a: any = new Error('boom');
      a.errors = errors;
      const e = await pr
        .wrapFetch(async () => {
          throw a;
        })('https://example.com/x')
        .catch((x) => x);
      expect(JSON.stringify(e.errors) ?? '').not.toContain(secret);
    });
  it('stream failure with string errors', async () => {
    const a: any = new Error('boom');
    a.errors = secret;
    const res = await pr.wrapFetch(
      async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              c.error(a);
            },
          }),
          { status: 200 }
        )
    )('https://example.com/x');
    const e = await res.text().catch((x) => x);
    const all = [e, e?.cause, e?.cause?.cause].map((x) => JSON.stringify(x?.errors) ?? '');
    expect(all.join('')).not.toContain(secret);
  });
});
