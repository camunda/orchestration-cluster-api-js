import fs from 'node:fs';
import path from 'node:path';

// Serialise a request body once per call, not once per HTTP attempt.
//
// Every `CamundaClient` operation (and every `/fn` per-operation function) runs one call
// through `toCancelable` (src/runtime/cancelable.ts), which creates one AbortSignal per call
// and passes it on every HTTP retry attempt. The generated client's `beforeRequest` runs the
// body serializer on every attempt, so under sustained backpressure (503 RESOURCE_EXHAUSTED)
// a create with a large variables payload is JSON-stringified again for each retry — 26 s of
// self time in a production profile (camunda/orchestration-cluster-api-js#974).
//
// `toCancelable` attaches a per-call cache object to its signal under
// `Symbol.for('@camunda8/orchestration-cluster-api/bodyCache')`. This hook makes
// `beforeRequest` reuse the cached serialization when the body object and the serializer are
// the same as on the previous attempt of that call. Only string results are cached:
// FormData/Blob bodies (multipart uploads) are rebuilt on every attempt as before. Requests
// whose signal carries no cache (the raw client, caller-supplied signals) are unaffected, so a
// caller that mutates and resends a body object always gets a fresh serialization.

const root = process.cwd();
const TARGET = 'src/gen/client/client.gen.ts';
const file = path.join(root, TARGET);
const TAG = '// #974: serialise the body once per call (hooks/post/660-serialize-body-once.ts)';

if (!fs.existsSync(file)) {
  console.error(`[serialize-body-once] ${TARGET} not found`);
  process.exit(1);
}
let source = fs.readFileSync(file, 'utf8');
if (source.includes(TAG)) {
  console.log(`[serialize-body-once] ${TARGET}: already patched`);
  process.exit(0);
}

const ANCHOR = `    if (opts.body !== undefined && opts.bodySerializer) {
      opts.serializedBody = opts.bodySerializer(opts.body) as string | undefined;
    }`;
if (!source.includes(ANCHOR)) {
  console.error(
    `[serialize-body-once] ${TARGET}: could not find the body serialization block — ` +
      'the @hey-api/client-fetch template may have changed; review this hook.'
  );
  process.exit(1);
}

source = source.replace(
  ANCHOR,
  `    if (opts.body !== undefined && opts.bodySerializer) {
      ${TAG}
      const cache = (opts.signal as unknown as Record<symbol, __BodyCache974> | null | undefined)?.[
        Symbol.for('@camunda8/orchestration-cluster-api/bodyCache')
      ];
      if (cache && cache.body === opts.body && cache.serializer === opts.bodySerializer) {
        opts.serializedBody = cache.value;
      } else {
        opts.serializedBody = opts.bodySerializer(opts.body) as string | undefined;
        if (cache && typeof opts.serializedBody === 'string') {
          cache.body = opts.body;
          cache.serializer = opts.bodySerializer;
          cache.value = opts.serializedBody;
        }
      }
    }`
);

source += `

${TAG}
type __BodyCache974 = { body?: unknown; serializer?: unknown; value?: string };
`;

fs.writeFileSync(file, source, 'utf8');
console.log(`[serialize-body-once] ${TARGET}: request bodies are serialised once per call`);
