import fs from 'node:fs';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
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

setFlagsFromString('--expose-gc');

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
        const shutdown = new AbortController();
        const ac = new AbortController();
        // Abort while fetch is in flight: the fallback detaches its listeners
        // once fetch settles, so that is the window the init signal must cover.
        const seen: boolean[] = [];
        const fetchMock = vi.fn(async (_input: Request, i?: RequestInit) => {
          const sig = i?.signal as AbortSignal;
          seen.push(sig.aborted);
          (abort === 'caller' ? ac : shutdown).abort();
          seen.push(sig.aborted);
          return path === 'sse'
            ? new Response('data: 1\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
            : new Response('{}');
        });
        const c = createClient(
          createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
        );
        c.interceptors.request.use((req) => new Request(req, { signal: shutdown.signal }));
        if (path === 'sse') {
          const { stream } = await (c as any).sse.get({
            url: '/x',
            signal: ac.signal,
            sseMaxRetryAttempts: 1,
          });
          const it = stream[Symbol.asyncIterator]();
          await it.next().catch(() => {});
          await it.return?.();
        } else {
          await (c as any).post({ url: '/x', body: { a: 1 }, signal: ac.signal }).catch(() => {});
        }
        expect(fetchMock).toHaveBeenCalled();
        expect(seen.slice(0, 2)).toEqual([false, true]);
      } finally {
        (AbortSignal as any).any = original;
      }
    };
    for (const p of ['request', 'sse'] as const) {
      for (const a of ['caller', 'interceptor'] as const) {
        it(`${p}: ${a} signal cancels`, () => run(p, a));
      }
    }

    // Aborts after headers arrive must still cancel the body read / SSE
    // stream: the init signal overrides the Request's, so the fallback link
    // has to live until the body finishes, errors or is cancelled.
    for (const p of ['request', 'sse'] as const) {
      for (const a of ['caller', 'interceptor'] as const) {
        it(`${p}: ${a} abort after headers cancels the body`, async () => {
          const original = (AbortSignal as any).any;
          (AbortSignal as any).any = undefined;
          try {
            const shutdown = new AbortController();
            const ac = new AbortController();
            let initSignal: AbortSignal | undefined;
            const fetchMock = vi.fn(async (_input: Request, i?: RequestInit) => {
              initSignal = i?.signal as AbortSignal;
              const enc = new TextEncoder();
              const body = new ReadableStream<Uint8Array>({
                start(ctrl) {
                  if (p === 'sse') ctrl.enqueue(enc.encode('data: 1\n\n'));
                  initSignal?.addEventListener('abort', () => ctrl.error(initSignal?.reason));
                },
              });
              return new Response(body, {
                headers: { 'Content-Type': p === 'sse' ? 'text/event-stream' : 'text/plain' },
              });
            });
            const c = createClient(
              createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
            );
            c.interceptors.request.use((req) => new Request(req, { signal: shutdown.signal }));
            const abort = () => (a === 'caller' ? ac : shutdown).abort();
            if (p === 'sse') {
              const { stream } = await (c as any).sse.get({
                url: '/x',
                signal: ac.signal,
                sseMaxRetryAttempts: 1,
              });
              const it = stream[Symbol.asyncIterator]();
              await it.next();
              expect(initSignal?.aborted).toBe(false);
              abort();
              await it.next().catch(() => {});
              await it.return?.();
            } else {
              const res = await (c as any).get({
                url: '/x',
                parseAs: 'stream',
                signal: ac.signal,
              });
              const reader = (res.data as ReadableStream).getReader();
              expect(initSignal?.aborted).toBe(false);
              abort();
              await reader.read().catch(() => {});
            }
            expect(initSignal?.aborted).toBe(true);
          } finally {
            (AbortSignal as any).any = original;
          }
        });
      }
    }

    // A long-lived source signal (shutdown signal from an interceptor, a
    // caller signal reused across polls) must not gain a listener per request.
    const cases = [
      ['sse', 'body'],
      // Consumer returns while the stream is still open.
      ['sse', 'open-stream'],
      // Non-OK response with a body: SSE throws/retries without reading it.
      ['sse', 'non-ok'],
      ['request', 'body'],
      ['request', 'content-length-0'],
      ['request', '204'],
      // Response processing fails: the error path must still detach.
      ['request', 'invalid-json'],
      ['request', 'response-interceptor-throws'],
      ['request', 'validator-throws'],
      ['request', 'error-interceptor-throws'],
      // A response interceptor swaps in a fresh Response, leaving ours unread.
      ['request', 'response-interceptor-replaces'],
      // ...or forwards the original body stream (read to completion).
      ['request', 'response-interceptor-forwards'],
    ] as const;
    for (const [p, shape] of cases) {
      it(`${p} (${shape}): long-lived signals do not accumulate listeners`, async () => {
        const original = (AbortSignal as any).any;
        (AbortSignal as any).any = undefined;
        const realAdd = AbortSignal.prototype.addEventListener;
        const realRemove = AbortSignal.prototype.removeEventListener;
        const addStacks: string[] = [];
        const add = vi
          .spyOn(AbortSignal.prototype, 'addEventListener')
          .mockImplementation(function (this: AbortSignal, ...a: any[]) {
            addStacks.push(new Error().stack ?? '');
            return (realAdd as any).apply(this, a);
          });
        const remove = vi
          .spyOn(AbortSignal.prototype, 'removeEventListener')
          .mockImplementation(function (this: AbortSignal, ...a: any[]) {
            return (realRemove as any).apply(this, a);
          });

        try {
          const shutdown = new AbortController();
          const caller = new AbortController();
          const fetchMock = vi.fn(async () =>
            p === 'sse'
              ? shape === 'non-ok'
                ? new Response('boom', { status: 500 })
                : shape === 'open-stream'
                  ? new Response(
                      new ReadableStream({
                        start: (c) => c.enqueue(new TextEncoder().encode('data: 1\n\n')),
                      }),
                      { headers: { 'Content-Type': 'text/event-stream' } }
                    )
                  : new Response('data: 1\n\n', {
                      headers: { 'Content-Type': 'text/event-stream' },
                    })
              : shape === '204'
                ? new Response(null, { status: 204 })
                : shape === 'content-length-0'
                  ? new Response(new ReadableStream({ start: (c) => c.close() }), {
                      headers: { 'Content-Length': '0', 'Content-Type': 'application/json' },
                    })
                  : shape === 'invalid-json'
                    ? new Response('not json', {
                        headers: { 'Content-Type': 'application/json' },
                      })
                    : shape === 'error-interceptor-throws'
                      ? new Response('boom', { status: 500 })
                      : new Response('{}')
          );
          const c = createClient(
            createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
          );
          c.interceptors.request.use((req) => new Request(req, { signal: shutdown.signal }));
          const retained: WeakRef<Response>[] = [];
          c.interceptors.response.use((res) => {
            retained.push(new WeakRef(res));
            if (shape === 'response-interceptor-throws') throw new Error('hook');
            if (shape === 'response-interceptor-replaces') return new Response('{}');
            if (shape === 'response-interceptor-forwards') {
              return new Response(res.body, { status: res.status, headers: res.headers });
            }
            return res;
          });
          if (shape === 'error-interceptor-throws') {
            c.interceptors.error.use(() => {
              throw new Error('hook');
            });
          }
          const tracked = new Set<AbortSignal>([shutdown.signal, caller.signal]);
          // Count only listeners the fallback attaches; undici's own Request
          // signal following (held weakly) is out of scope here.
          const fromHelper = (k: number) =>
            add.mock.calls[k][0] === 'abort' &&
            tracked.has(add.mock.contexts[k] as AbortSignal) &&
            addStacks[k].includes('__anySignal879');
          const count = () => {
            const live = new Set<string>();
            const key = (sig: unknown, fn: unknown) =>
              `${[...tracked].indexOf(sig as AbortSignal)}:${fns.indexOf(fn)}`;
            const fns: unknown[] = [];
            add.mock.calls.forEach((c, k) => {
              if (!fromHelper(k)) return;
              fns.push(c[1]);
              live.add(key(add.mock.contexts[k], c[1]));
            });
            remove.mock.calls.forEach((c, k) => {
              live.delete(key(remove.mock.contexts[k], c[1]));
            });
            return live.size;
          };
          const N = 20;
          for (let k = 0; k < N; k++) {
            if (p === 'sse') {
              const { stream } = await (c as any).sse.get({
                url: '/x',
                signal: caller.signal,
                sseMaxRetryAttempts: 1,
              });
              const it = stream[Symbol.asyncIterator]();
              await it.next();
              await it.return?.();
            } else {
              await (c as any)
                .post({
                  url: '/x',
                  body: { a: 1 },
                  signal: caller.signal,
                  throwOnError: true,
                  ...(shape === 'validator-throws'
                    ? {
                        responseValidator: async () => {
                          throw new Error('invalid');
                        },
                      }
                    : {}),
                })
                .catch(() => {});
            }
          }
          expect(fetchMock).toHaveBeenCalledTimes(N);
          // Allow a constant overhead (e.g. one per-stream handler), not N.
          expect(add.mock.calls.some((_, k) => fromHelper(k))).toBe(true);
          expect(count()).toBe(0);
          // Nothing keeps the responses alive once the calls settled.
          if (p === 'request') {
            fetchMock.mockClear(); // the mock records the responses it returned
            const gc = runInNewContext('gc') as () => void;
            for (let k = 0; k < 5 && retained.some((r) => r.deref()); k++) {
              await new Promise((r) => setTimeout(r, 0));
              gc();
            }
            expect(retained.length).toBe(N);
            expect(retained.filter((r) => r.deref()).length).toBe(0);
          }
        } finally {
          add.mockRestore();
          remove.mockRestore();
          (AbortSignal as any).any = original;
        }
      });
    }
  });

  it('request() without AbortSignal.any: stream bodies keep BYOB reader support', async () => {
    const original = (AbortSignal as any).any;
    (AbortSignal as any).any = undefined;
    try {
      const bytes = new TextEncoder().encode('hello');
      const fetchMock = vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              type: 'bytes',
              start: (c) => {
                c.enqueue(bytes.slice());
                c.close();
              },
            })
          )
      );
      const c = createClient(
        createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
      );
      const caller = new AbortController();
      const { data } = await (c as any).get({
        url: '/x',
        parseAs: 'stream',
        signal: caller.signal,
      });
      const reader = (data as ReadableStream<Uint8Array>).getReader({ mode: 'byob' });
      const out: number[] = [];
      for (;;) {
        const { done, value } = await reader.read(new Uint8Array(16));
        if (done) break;
        out.push(...value);
      }
      expect(new TextDecoder().decode(new Uint8Array(out))).toBe('hello');
    } finally {
      (AbortSignal as any).any = original;
    }
  });
});

describe('fallback body wrapper accepts every chunk the original stream yields (#879)', () => {
  const chunks: [string, unknown[], string][] = [
    [
      'empty Uint8Array chunks',
      [new Uint8Array(0), 'he', new Uint8Array(0), 'llo', new Uint8Array(0)],
      'hello',
    ],
    [
      'non-Uint8Array views and ArrayBuffers',
      [
        new DataView(new TextEncoder().encode('he').buffer),
        'l',
        new TextEncoder().encode('lo').buffer,
      ],
      'hello',
    ],
  ];
  for (const parseAs of ['text', 'stream'] as const) {
    for (const [name, parts, expected] of chunks) {
      it(`${parseAs}: ${name}`, async () => {
        const original = (AbortSignal as any).any;
        (AbortSignal as any).any = undefined;
        try {
          const fetchMock = vi.fn(async () => {
            const body = new ReadableStream({
              start: (c) => {
                for (const p of parts)
                  c.enqueue(typeof p === 'string' ? new TextEncoder().encode(p) : p);
                c.close();
              },
            });
            return new Response(body as any);
          });
          const c = createClient(
            createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
          );
          const caller = new AbortController();
          const { data, error } = await (c as any).get({
            url: '/x',
            parseAs,
            signal: caller.signal,
          });
          expect(error).toBeUndefined();
          let text = data as string;
          if (parseAs === 'stream') text = await new Response(data as ReadableStream).text();
          expect(text).toBe(expected);
        } finally {
          (AbortSignal as any).any = original;
        }
      });
    }
  }
});

describe('interceptor replacements that forward the tracked body stay readable (#879)', () => {
  for (const native of [true, false]) {
    for (const parseAs of ['stream', 'text'] as const) {
      it(`${parseAs} (AbortSignal.any ${native ? 'native' : 'fallback'}): new Response(res.body)`, async () => {
        const original = (AbortSignal as any).any;
        if (!native) (AbortSignal as any).any = undefined;
        try {
          const fetchMock = vi.fn(async () => new Response('hello'));
          const c = createClient(
            createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
          );
          c.interceptors.response.use(
            (res: Response) => new Response(res.body, { status: res.status, headers: res.headers })
          );
          const caller = new AbortController();
          const { data, error } = await (c as any).get({
            url: '/x',
            parseAs,
            signal: caller.signal,
          });
          expect(error).toBeUndefined();
          let text = data as string;
          if (parseAs === 'stream') text = await new Response(data as ReadableStream).text();
          expect(text).toBe('hello');
        } finally {
          (AbortSignal as any).any = original;
        }
      });
    }
  }
});
