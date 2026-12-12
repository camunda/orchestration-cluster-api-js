import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, createConfig } from '../src/gen/client';

// camunda/orchestration-cluster-api-js#896 (follow-up to #882 / #879).
//
// A response interceptor may read part of a response body and then abandon it:
// cancel its reader, hit a stream error, release its lock and replace the
// response, or throw. In every case the client must
//  - remove the abort listeners the AbortSignal.any fallback attached to the
//    caller / interceptor signals,
//  - cancel (release) the underlying fetch body stream,
//  - retain no reference to the Response.

setFlagsFromString('--expose-gc');

type Abandon =
  | 'reader-cancel-replace'
  | 'reader-cancel-throw'
  | 'stream-error-replace'
  | 'stream-error-throw'
  | 'release-lock-replace'
  | 'release-lock-throw';

const SHAPES: Abandon[] = [
  'reader-cancel-replace',
  'reader-cancel-throw',
  'stream-error-replace',
  'stream-error-throw',
  'release-lock-replace',
  'release-lock-throw',
];

describe('interceptor abandons a partially read response body (#896)', () => {
  let original: unknown;
  let listeners: Map<AbortSignal, Set<unknown>>;
  let add: ReturnType<typeof vi.spyOn>;
  let remove: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    original = (AbortSignal as any).any;
    listeners = new Map();
    const realAdd = AbortSignal.prototype.addEventListener;
    const realRemove = AbortSignal.prototype.removeEventListener;
    add = vi.spyOn(AbortSignal.prototype, 'addEventListener').mockImplementation(function (
      this: AbortSignal,
      ...a: any[]
    ) {
      // Count only listeners the AbortSignal.any fallback attaches; undici's
      // own Request signal following (held weakly) is out of scope.
      if (
        a[0] === 'abort' &&
        listeners.has(this) &&
        (new Error().stack ?? '').includes('__anySignal879')
      )
        listeners.get(this)!.add(a[1]);
      return (realAdd as any).apply(this, a);
    });
    remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener').mockImplementation(function (
      this: AbortSignal,
      ...a: any[]
    ) {
      if (a[0] === 'abort') listeners.get(this)?.delete(a[1]);
      return (realRemove as any).apply(this, a);
    });
  });

  afterEach(() => {
    add.mockRestore();
    remove.mockRestore();
    (AbortSignal as any).any = original;
  });

  for (const native of [false, true]) {
    for (const shape of SHAPES) {
      it(`${shape} (AbortSignal.any ${native ? 'native' : 'fallback'})`, async () => {
        if (!native) (AbortSignal as any).any = undefined;
        const caller = new AbortController();
        const shutdown = new AbortController();
        listeners.set(caller.signal, new Set());
        listeners.set(shutdown.signal, new Set());

        const N = 5;
        let cancelled = 0;
        let pulls = 0;
        const fetchMock = vi.fn(async () => {
          const enc = new TextEncoder();
          let sent = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              pulls++;
              if (sent++ === 0) return ctrl.enqueue(enc.encode('{"a":'));
              if (shape.startsWith('stream-error')) return ctrl.error(new Error('boom'));
              // Otherwise the body never ends: only cancel() releases it.
              return new Promise(() => {});
            },
            cancel() {
              cancelled++;
            },
          });
          return new Response(body, { headers: { 'Content-Type': 'application/json' } });
        });

        const c = createClient(
          createConfig({ baseUrl: 'https://example.invalid', fetch: fetchMock as any })
        );
        c.interceptors.request.use((req) => {
          const replacement = new Request(req, { signal: shutdown.signal });
          // The replacement's signal is a distinct dependent signal: track it
          // in the shutdown bucket so its listener cleanup is asserted too.
          listeners.set(replacement.signal, listeners.get(shutdown.signal)!);
          return replacement;
        });
        const retained: WeakRef<Response>[] = [];
        c.interceptors.response.use(async (res) => {
          retained.push(new WeakRef(res));
          const reader = res.body!.getReader();
          const first = await reader.read();
          expect(first.done).toBe(false);
          if (shape.startsWith('reader-cancel')) {
            await reader.cancel('abandoned');
          } else if (shape.startsWith('stream-error')) {
            await expect(reader.read()).rejects.toThrow('boom');
          } else {
            reader.releaseLock();
          }
          if (shape.endsWith('-throw')) throw new Error('interceptor gave up');
          return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
        });

        for (let k = 0; k < N; k++) {
          const call = (c as any).get({ url: '/x', signal: caller.signal, throwOnError: true });
          if (shape.endsWith('-throw')) {
            await expect(call).rejects.toThrow('interceptor gave up');
          } else {
            await call;
          }
        }
        expect(fetchMock).toHaveBeenCalledTimes(N);
        expect(pulls).toBeGreaterThanOrEqual(N);

        // Abort listeners on the long-lived signals are all removed.
        expect(listeners.get(caller.signal)!.size).toBe(0);
        expect(listeners.get(shutdown.signal)!.size).toBe(0);

        // The underlying body stream is cancelled (an errored one is already
        // released by the error itself).
        await new Promise((r) => setTimeout(r, 0));
        if (!shape.startsWith('stream-error')) expect(cancelled).toBe(N);

        // No response state is retained once the calls settled.
        fetchMock.mockClear();
        const gc = runInNewContext('gc') as () => void;
        for (let k = 0; k < 5 && retained.some((r) => r.deref()); k++) {
          await new Promise((r) => setTimeout(r, 0));
          gc();
        }
        expect(retained.length).toBe(N);
        expect(retained.filter((r) => r.deref()).length).toBe(0);
      });
    }
  }
});
