import fs from 'node:fs';
import path from 'node:path';

// Pass the caller's AbortSignal in the `fetch` init, not only via the Request.
//
// The generated client builds `new Request(url, { signal })` (and request
// interceptors copy it again with `new Request(request, ...)`), then calls
// `fetch(request)`. In the undici bundled with Node 22/24 (6.x/7.x) a Request's
// signal follows its source signal through a WeakRef; once nothing else holds
// the Request, a GC collects the follower and aborting the caller's signal
// (including `CancelablePromise.cancel()`) no longer aborts the in-flight
// fetch — its socket stays open. Passing the signal in the fetch init hands it
// to undici directly, which survives GC.
//
// See camunda/orchestration-cluster-api-js#879; fixed upstream in undici
// 8.12.4 (nodejs/undici#6070), which Node 22/24 do not bundle.
//
// A request interceptor (or SSE `onRequest`) may return a Request carrying a
// different signal (timeout, shutdown). The init signal overrides the
// Request's, so we pass `AbortSignal.any([source, request.signal])`: the caller
// signal is still held directly (GC-safe) and the final Request's signal keeps
// cancelling. `request` stays referenced for the whole call, so its signal
// stays alive too.
//
// `AbortSignal.any` is missing in browsers the SDK supports (Safari < 17.4,
// Chrome < 116, Firefox < 124), so the patched files get a local helper that
// uses it when present and otherwise links both sources to one controller.
// The fallback's listeners stay attached until the response body finishes,
// errors or is cancelled (`track`), because the init signal also governs body
// reads and SSE streams; they are detached then (or when fetch rejects), so a
// long-lived source signal does not gain one listener per request. The SSE
// loop can leave a body unfinished (consumer returns from an open stream, or a
// non-OK response throws into the retry path), so it cancels the body and
// disposes the link itself on those paths. Likewise \`request()\` releases the
// link and cancels an unread body in a \`finally\` when a response interceptor
// abandons it (returns a different Response), or whenever response
// processing fails (a throwing interceptor, parse or validator).

const root = process.cwd();
const TAG = '/* #879: signal in fetch init survives GC (v6) */';

const HELPER = `

${TAG}
function __anySignal879(signals: AbortSignal[]): {
  signal: AbortSignal;
  dispose: () => void;
  track: (response: Response) => Response;
} {
  const any = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') {
    return { signal: any.call(AbortSignal, signals), dispose: () => {}, track: (r) => r };
  }
  const controller = new AbortController();
  const listeners = new Map<AbortSignal, () => void>();
  const dispose = () => {
    for (const [s, l] of listeners) s.removeEventListener('abort', l);
    listeners.clear();
  };
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    const l = () => {
      dispose();
      controller.abort(s.reason);
    };
    listeners.set(s, l);
    s.addEventListener('abort', l, { once: true });
  }
  if (controller.signal.aborted) dispose();
  // Keep the link until the body is done, then detach.
  const track = (response: Response): Response => {
    const body = response.body;
    // The client returns without reading the body for these (empty) responses.
    const empty =
      [204, 205, 304].includes(response.status) ||
      response.headers.get('Content-Length') === '0';
    if (!body || empty || listeners.size === 0) {
      dispose();
      return response;
    }
    const reader = body.getReader();
    const source: UnderlyingDefaultSource<Uint8Array> = {
      async pull(ctrl) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              dispose();
              ctrl.close();
              // A pending BYOB read on a byte stream resolves only via respond(0).
              (ctrl as { byobRequest?: { respond(n: number): void } | null }).byobRequest?.respond(0);
              return;
            }
            // A byte stream rejects zero-length chunks and non-view chunks, and
            // detaches the enqueued buffer: skip empties, enqueue a Uint8Array copy.
            const chunk: unknown = value;
            const bytes = ArrayBuffer.isView(chunk)
              ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice()
              : chunk instanceof ArrayBuffer
                ? new Uint8Array(chunk.slice(0))
                : undefined;
            if (!bytes) throw new TypeError('Response body chunk is not an ArrayBuffer or ArrayBufferView');
            if (bytes.byteLength === 0) continue;
            ctrl.enqueue(bytes);
            return;
          }
        } catch (e) {
          dispose();
          ctrl.error(e);
        }
      },
      cancel(reason) {
        dispose();
        return reader.cancel(reason);
      },
    };
    // Keep BYOB reader support (parseAs: 'stream') where byte streams exist.
    let wrapped: ReadableStream<Uint8Array>;
    try {
      wrapped = new ReadableStream({ ...source, type: 'bytes' } as never);
    } catch {
      wrapped = new ReadableStream<Uint8Array>(source);
    }
    const tracked = new Response(wrapped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    for (const k of ['url', 'redirected', 'type'] as const) {
      Object.defineProperty(tracked, k, { value: response[k] });
    }
    return tracked;
  };
  return { signal: controller.signal, dispose, track };
}
`;

const PATCHES: { target: string; edits: { from: string; to: string }[] }[] = [
  {
    target: 'src/gen/client/client.gen.ts',
    edits: [
      {
        // Hoist the link so the outer \`finally\` can release it on failure.
        from: 'let __isHttpErrorResponse = false;',
        to: `let __isHttpErrorResponse = false;
    let __sig879: ReturnType<typeof __anySignal879> | undefined;
    let __tracked879: Response | undefined;
    let __failed879 = false;`,
      },
      {
        from: 'response = await _fetch(request);',
        to: `__sig879 = opts.signal ? __anySignal879([opts.signal, request.signal]) : undefined; ${TAG}
      try {
        response = await _fetch(request, __sig879 ? { signal: __sig879.signal } : undefined);
      } catch (e) {
        __sig879?.dispose();
        throw e;
      }
      if (__sig879) response = __tracked879 = __sig879.track(response);`,
      },
      {
        // Response processing failed (interceptor, parse, validator, HTTP
        // error): the body may be unread, so detach and cancel it here.
        from: `    } catch (error) {
      let finalError = error;`,
        to: `    } catch (error) {
      __failed879 = true;
      let finalError = error;`,
      },
      {
        from: `            error: finalError,
            request,
            response,
          };
    }
  };`,
        to: `            error: finalError,
            request,
            response,
          };
    } finally {
      // Release an abandoned tracked body: on failure, or when a response
      // interceptor replaced it without reading or forwarding its stream.
      // (A read or piped body is locked; one forwarded as-is via
      // \`new Response(res.body)\` is shared and unlocked until the caller
      // reads it, so keep it. track() detaches when the body ends.)
      // A partially read body whose reader was released is disturbed
      // (\`bodyUsed\`) but still unlocked and open: cancel it too (#896).
      if (
        __tracked879 &&
        (__failed879 || (response !== __tracked879 && response?.body !== __tracked879.body))
      ) {
        if (__failed879) __sig879?.dispose();
        if (__tracked879.body && !__tracked879.body.locked) {
          __sig879?.dispose();
          __tracked879.body.cancel().catch(() => {});
        }
      } else if (__failed879) {
        __sig879?.dispose();
      }
      __sig879 = undefined;
      __tracked879 = undefined;
    }
  };`,
      },
    ],
  },
  {
    target: 'src/gen/core/serverSentEvents.gen.ts',
    edits: [
      {
        from: 'const response = await _fetch(request);',
        to: `const __sig879 = __anySignal879([signal, request.signal]); ${TAG}
        let response: Response;
        try {
          response = __sig879.track(await _fetch(request, { signal: __sig879.signal }));
        } catch (e) {
          __sig879.dispose();
          throw e;
        }`,
      },
      {
        // Non-OK: the body is never read; release it and the link before retrying.
        from: 'if (!response.ok) throw new Error(`SSE failed: ${response.status} ${response.statusText}`);',
        to: `if (!response.ok) {
          __sig879.dispose();
          response.body?.cancel().catch(() => {});
          throw new Error(\`SSE failed: \${response.status} \${response.statusText}\`);
        }`,
      },
      {
        // Consumer returned (or the loop threw) with the stream still open.
        from: `signal.removeEventListener('abort', abortHandler);
          reader.releaseLock();`,
        to: `signal.removeEventListener('abort', abortHandler);
          reader.cancel().catch(() => {});
          reader.releaseLock();
          __sig879.dispose();`,
      },
    ],
  },
];

for (const { target, edits } of PATCHES) {
  const file = path.join(root, target);
  if (!fs.existsSync(file)) {
    console.error(`[pass-signal-to-fetch] ${target} not found`);
    process.exit(1);
  }
  const source = fs.readFileSync(file, 'utf8');
  if (source.includes(TAG)) {
    console.log(`[pass-signal-to-fetch] ${target} already patched — skipping`);
    continue;
  }
  let out = source;
  for (const { from, to } of edits) {
    const count = out.split(from).length - 1;
    if (count !== 1) {
      console.error(
        `[pass-signal-to-fetch] ${target}: expected exactly one \`${from}\`, found ${count} — ` +
          'the @hey-api/client-fetch template may have changed; review this hook.'
      );
      process.exit(1);
    }
    out = out.replace(from, () => to);
  }
  fs.writeFileSync(file, out + HELPER, 'utf8');
  console.log(`[pass-signal-to-fetch] ${target}: caller signal now passed in fetch init`);
}
