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

const root = process.cwd();
const TAG = '/* #879: signal in fetch init survives GC (v3) */';

const HELPER = `

${TAG}
function __anySignal879(signals: AbortSignal[]): AbortSignal {
  const any = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') return any.call(AbortSignal, signals);
  const controller = new AbortController();
  const listeners = new Map<AbortSignal, () => void>();
  const onAbort = (s: AbortSignal) => {
    for (const [other, l] of listeners) other.removeEventListener('abort', l);
    controller.abort(s.reason);
  };
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    const l = () => onAbort(s);
    listeners.set(s, l);
    s.addEventListener('abort', l, { once: true });
  }
  if (controller.signal.aborted) {
    for (const [s, l] of listeners) s.removeEventListener('abort', l);
  }
  return controller.signal;
}
`;

const PATCHES: { target: string; from: string; to: string }[] = [
  {
    target: 'src/gen/client/client.gen.ts',
    from: 'response = await _fetch(request);',
    to: `response = await _fetch(request, opts.signal ? { signal: __anySignal879([opts.signal, request.signal]) } : undefined); ${TAG}`,
  },
  {
    target: 'src/gen/core/serverSentEvents.gen.ts',
    from: 'const response = await _fetch(request);',
    to: `const response = await _fetch(request, { signal: __anySignal879([signal, request.signal]) }); ${TAG}`,
  },
];

for (const { target, from, to } of PATCHES) {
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
  const count = source.split(from).length - 1;
  if (count !== 1) {
    console.error(
      `[pass-signal-to-fetch] ${target}: expected exactly one \`${from}\`, found ${count} — ` +
        'the @hey-api/client-fetch template may have changed; review this hook.'
    );
    process.exit(1);
  }
  fs.writeFileSync(file, source.replace(from, to) + HELPER, 'utf8');
  console.log(`[pass-signal-to-fetch] ${target}: caller signal now passed in fetch init`);
}
