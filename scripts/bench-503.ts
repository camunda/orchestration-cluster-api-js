/**
 * Micro-benchmark: CPU per create attempt under 503 backpressure vs. the 2xx path (#974).
 *
 * Drives `createProcessInstance` (LEGACY backpressure profile, no client-side limiter) with a
 * 10 KB variables payload against a local keep-alive HTTP server that answers either
 * 503 RESOURCE_EXHAUSTED problem+json or 200, and reports CPU ms per HTTP attempt, the number
 * of server-side sockets opened and closed, and the 503/2xx CPU ratio.
 *
 * Exits non-zero when sockets are closed (connection churn) or the 503 path costs more than
 * twice the 2xx path. CPU time includes the in-process mock server, which does the same work
 * in both modes. This is a benchmark, not a unit test: run it on an otherwise idle machine.
 *
 *   npm run bench:503 [-- --calls 4000 --concurrency 50 --attempts 5 --close]
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createCamundaClient } from '../src';

const arg = (name: string, dflt: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : dflt;
};
const CALLS = arg('calls', 4000);
const CONCURRENCY = arg('concurrency', 50);
const ATTEMPTS = arg('attempts', 5);
// --close: answer 503 with `Connection: close`, as the Camunda gateway does under backpressure
// (camunda/camunda#73697). Socket churn is then expected and not a failure.
const CLOSE = process.argv.includes('--close');

const PROBLEM = JSON.stringify({
  type: 'about:blank',
  title: 'RESOURCE_EXHAUSTED',
  status: 503,
  detail: 'Expected to handle REST API request, but request was rejected due to backpressure',
  instance: '/v2/process-instances',
});
const CREATED = JSON.stringify({
  processDefinitionId: 'p',
  processDefinitionVersion: 1,
  tenantId: '<default>',
  variables: {},
  processDefinitionKey: '2251799813685249',
  processInstanceKey: '2251799813685250',
  tags: [],
});

async function run(mode: '503' | '200') {
  let requests = 0;
  let opened = 0;
  let closed = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests++;
      if (mode === '503') {
        res.writeHead(503, {
          'content-type': 'application/problem+json',
          ...(CLOSE ? { connection: 'close' } : {}),
        });
        res.end(PROBLEM);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(CREATED);
      }
    });
  });
  // Idle sockets must not time out mid-run: a close here means the client dropped it.
  server.keepAliveTimeout = 120_000;
  server.on('connection', (s) => {
    opened++;
    s.on('close', () => closed++);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const camunda = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v2`,
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'LEGACY',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: ATTEMPTS,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
      CAMUNDA_SDK_LOG_LEVEL: 'silent',
    } as any,
  });
  const variables = { payload: 'x'.repeat(10_000) };
  let started = 0;
  const cpu0 = process.cpuUsage();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (started++ < CALLS) {
        await camunda
          .createProcessInstance({ processDefinitionId: 'p' as any, variables })
          .catch(() => undefined);
      }
    })
  );
  const cpu = process.cpuUsage(cpu0);
  const closedDuringRun = closed;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  return {
    mode,
    requests,
    socketsOpened: opened,
    socketsClosed: closedDuringRun,
    cpuMsPerAttempt: (cpu.user + cpu.system) / 1000 / requests,
    cpuMsPerCall: (cpu.user + cpu.system) / 1000 / CALLS,
  };
}

// Warm up JIT and lazy module loading, then measure.
await run('200');
const ok = await run('200');
const busy = await run('503');
let failed = false;
for (const r of [ok, busy]) {
  if (!(r.requests > 0)) {
    console.error(
      `FAIL: mode ${r.mode} issued no HTTP requests (check --concurrency / client errors)`
    );
    failed = true;
  }
}
const ratio = busy.cpuMsPerAttempt / ok.cpuMsPerAttempt;
console.table([ok, busy]);
console.log(`503/2xx CPU per attempt ratio: ${ratio.toFixed(2)}`);
if (!CLOSE && busy.socketsClosed > 0) {
  console.error(`FAIL: ${busy.socketsClosed} sockets closed under 503 load (connection churn)`);
  failed = true;
}
if (!Number.isFinite(ratio) || ratio > 2) {
  console.error('FAIL: a 503 attempt costs more than 2x a 2xx attempt');
  failed = true;
}
process.exit(failed ? 1 : 0);
