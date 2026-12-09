import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createClient, createConfig } from '../src/gen/client';

// Regression guard for camunda/orchestration-cluster-api-js#879.
//
// The bundled undici in Node 22/24 links a `Request`'s signal to the source
// signal through a WeakRef. If nothing else holds the `Request`, a GC breaks
// the link: aborting the caller's signal (or `CancelablePromise.cancel()`) no
// longer aborts the in-flight `fetch`, and its socket stays open. Passing the
// signal in the `fetch` init as well hands it to undici directly and survives
// GC (fixed upstream in undici 8.12.4 / nodejs/undici#6070).
//
// Contract: every fetch call site in the generated client forwards the caller
// signal in the fetch init, not only via an (interceptor-copied) Request.
// Patched by hooks/post/650-pass-signal-to-fetch.ts.

const GEN = path.join(__dirname, '..', 'src', 'gen');

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('fetch signal propagation survives GC (#879)', () => {
  it('every generated fetch call site passes the signal in the fetch init', () => {
    const offenders: string[] = [];
    let sites = 0;
    for (const file of walk(GEN)) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/await _fetch\(([^)]*)\)/g)) {
        sites++;
        if (!/signal/.test(m[1])) offenders.push(`${path.relative(GEN, file)}: ${m[0]}`);
      }
    }
    expect(sites).toBeGreaterThanOrEqual(2);
    expect(offenders).toEqual([]);
  });

  it('request(): caller signal reaches fetch init even after interceptors copy the Request', async () => {
    const fetchMock = vi.fn(async (_input: Request, _init?: RequestInit) => new Response('{}'));
    const c = createClient(
      createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
    );
    c.interceptors.request.use((req) => new Request(req, { headers: { 'x-copy': '1' } }));
    const ac = new AbortController();
    await (c as any).post({ url: '/x', body: { a: 1 }, signal: ac.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sig = fetchMock.mock.calls[0][1]?.signal as AbortSignal;
    expect(sig.aborted).toBe(false);
    ac.abort();
    expect(sig.aborted).toBe(true);
  });

  // An interceptor may attach its own signal (timeout, shutdown). The init
  // signal must not drop it: both the caller signal and the signal of the
  // Request handed to fetch must cancel the request.
  it('request(): interceptor-supplied signal still cancels when a caller signal is present', async () => {
    const fetchMock = vi.fn(async (_input: Request, _init?: RequestInit) => new Response('{}'));
    const c = createClient(
      createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
    );
    const shutdown = new AbortController();
    c.interceptors.request.use((req) => new Request(req, { signal: shutdown.signal }));
    const ac = new AbortController();
    await (c as any).post({ url: '/x', body: { a: 1 }, signal: ac.signal });
    const sig = fetchMock.mock.calls[0][1]?.signal as AbortSignal;
    expect(sig.aborted).toBe(false);
    shutdown.abort();
    expect(sig.aborted).toBe(true);
  });

  it('request(): without a caller signal, fetch init stays untouched', async () => {
    const fetchMock = vi.fn(async (_input: Request, _init?: RequestInit) => new Response('{}'));
    const c = createClient(
      createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
    );
    await (c as any).get({ url: '/x' });
    expect(fetchMock.mock.calls[0][1]).toBeUndefined();
  });

  it('sse: caller signal reaches fetch init', async () => {
    const ac = new AbortController();
    const fetchMock = vi.fn(async (_input: Request, _init?: RequestInit) => {
      ac.abort();
      return new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const c = createClient(
      createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
    );
    const { stream } = await (c as any).sse.get({ url: '/x', signal: ac.signal });
    try {
      for await (const _ of stream) break;
    } catch {
      /* abort is fine */
    }
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  for (const withCaller of [true, false]) {
    it(`sse: interceptor-supplied signal still cancels (caller signal: ${withCaller})`, async () => {
      let init: RequestInit | undefined;
      const fetchMock = vi.fn(async (_input: Request, i?: RequestInit) => {
        init = i;
        return new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      });
      const c = createClient(
        createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
      );
      const shutdown = new AbortController();
      c.interceptors.request.use((req) => new Request(req, { signal: shutdown.signal }));
      const ac = new AbortController();
      const { stream } = await (c as any).sse.get({
        url: '/x',
        ...(withCaller ? { signal: ac.signal } : {}),
      });
      const it = stream[Symbol.asyncIterator]();
      await it.next();
      const sig = init?.signal as AbortSignal;
      expect(sig.aborted).toBe(false);
      shutdown.abort();
      expect(sig.aborted).toBe(true);
      ac.abort();
      await it.return?.();
    });
  }
  // Browsers before Safari 17.4 / Chrome 116 / Firefox 124 lack
  // AbortSignal.any. The combined init signal must not depend on it.
  describe('without AbortSignal.any', () => {
    const run = async (path: 'request' | 'sse', abort: 'caller' | 'interceptor') => {
      const original = (AbortSignal as any).any;
      (AbortSignal as any).any = undefined;
      try {
        let init: RequestInit | undefined;
        const fetchMock = vi.fn(async (_input: Request, i?: RequestInit) => {
          init = i;
          return path === 'sse'
            ? new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
            : new Response('{}');
        });
        const c = createClient(
          createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
        );
        const shutdown = new AbortController();
        c.interceptors.request.use((req) => new Request(req, { signal: shutdown.signal }));
        const ac = new AbortController();
        let it: AsyncIterator<unknown> | undefined;
        if (path === 'sse') {
          const { stream } = await (c as any).sse.get({ url: '/x', signal: ac.signal });
          it = stream[Symbol.asyncIterator]();
          await it!.next();
        } else {
          await (c as any).post({ url: '/x', body: { a: 1 }, signal: ac.signal });
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const sig = init?.signal as AbortSignal;
        expect(sig.aborted).toBe(false);
        (abort === 'caller' ? ac : shutdown).abort();
        expect(sig.aborted).toBe(true);
        ac.abort();
        await it?.return?.();
      } finally {
        (AbortSignal as any).any = original;
      }
    };
    for (const p of ['request', 'sse'] as const) {
      for (const a of ['caller', 'interceptor'] as const) {
        it(`${p}: ${a} signal cancels`, () => run(p, a));
      }
    }
  });
});
