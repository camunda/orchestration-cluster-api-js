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

const root = process.cwd();
const TAG = '/* #879: signal in fetch init survives GC */';

const PATCHES: { target: string; from: string; to: string }[] = [
  {
    target: 'src/gen/client/client.gen.ts',
    from: 'response = await _fetch(request);',
    to: `response = await _fetch(request, opts.signal ? { signal: opts.signal } : undefined); ${TAG}`,
  },
  {
    target: 'src/gen/core/serverSentEvents.gen.ts',
    from: 'const response = await _fetch(request);',
    to: `const response = await _fetch(request, { signal }); ${TAG}`,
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
  fs.writeFileSync(file, source.replace(from, to), 'utf8');
  console.log(`[pass-signal-to-fetch] ${target}: caller signal now passed in fetch init`);
}
