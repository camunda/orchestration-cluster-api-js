import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { createLiveClock } from '../src/runtime/clock';
import { bounded, FakeWebSocket } from './falcon-fake-ws';

/**
 * A Falcon socket stays bound to the endpoint it was opened against. After configure() moves the
 * client to another endpoint, jobs the old one still pushes must not move the client's HTTP gate.
 */

const A = 'http://a:8080';
const B = 'http://b:8080';
/** Past the gate's recovery, decay and unlimited intervals: one healthy signal restores permits. */
const LONG_QUIET_MS = 120_000;

let skewMs = 0;
const clients: Array<{ stopAllWorkers(): void }> = [];

function setup(config: Record<string, string> = {}) {
  const fetch = vi.fn(async (input: any) => {
    const url = String(input?.url ?? input);
    // Never settles: no REST activation outcome may reach the gate during these tests.
    if (url.endsWith('/jobs/activation')) return new Promise<Response>(() => {});
    if (url.endsWith('/v2/topology'))
      return new Response(JSON.stringify({ brokers: [], nano: { falconPath: '/falcon' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    return new Response(null, { status: 204 });
  });
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: A,
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
      ...config,
    } as any,
    fetch: fetch as any,
    clock: createLiveClock(() => Date.now() + skewMs),
  });
  clients.push(c);
  return c;
}

async function openStream() {
  const c = setup();
  const opening = c.openJobStream();
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
  const stream = await bounded(opening, 2000, 'openJobStream');
  expect(stream.transport).toBe('falcon');
  stream.subscribe({ type: 'a', credits: 5, onJob: () => {} });
  return { c, ws };
}

async function openWorker() {
  const c = setup({ CAMUNDA_WORKER_TRANSPORT: 'auto' });
  const w = c.createJobWorker({
    jobType: 'a',
    maxParallelJobs: 5,
    jobHandler: (j: any) => j.ignore(),
  } as any);
  const ws = await FakeWebSocket.next();
  ws.serverSend({ type: 'welcome', heartbeatMs: 0 });
  await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
  expect(w.transport).toBe('falcon');
  return { c, ws, w };
}

/** Drive the gate to its floor, then let enough time pass for a healthy signal to restore it. */
function backOff(c: any) {
  for (let i = 0; i < 12; i++) c._bp.recordBackpressure();
  skewMs += LONG_QUIET_MS;
  const s = c.getBackpressureState();
  expect(s.consecutive).toBe(12);
  expect(s.permitsMax).toBe(1);
  expect(s.backoffMs).toBeGreaterThan(0);
  return s;
}

const pushJob = (ws: FakeWebSocket) =>
  ws.serverSend({
    type: 'job',
    job: { jobKey: '1', type: 'a', processInstanceKey: '9', retries: 3 },
  });

/** The current endpoint's push is a healthy activation: backoff cleared, permits restored. */
function expectHealthy(c: any) {
  const s = c.getBackpressureState();
  expect(s.consecutive).toBe(0);
  expect(s.backoffMs).toBe(0);
  expect(s.permitsMax === null || s.permitsMax > 1).toBe(true);
}

beforeEach(() => {
  skewMs = 0;
  vi.stubGlobal('WebSocket', FakeWebSocket);
});
afterEach(() => {
  for (const c of clients.splice(0)) c.stopAllWorkers();
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

const endpointChanges: Array<[string, Record<string, string>]> = [
  ['another address', { CAMUNDA_REST_ADDRESS: B }],
  ['exact-address mode', { CAMUNDA_REST_ADDRESS_EXACT: 'true' }],
];

describe('a job pushed by a previous endpoint does not move the gate', () => {
  for (const [what, change] of endpointChanges) {
    it(`job stream, configure() to ${what}`, async () => {
      const { c, ws } = await openStream();
      c.configure({ config: change as any });
      const before = backOff(c);
      pushJob(ws);
      expect(c.getBackpressureState()).toEqual(before);
    });

    // Moving to REST selects no new Falcon transport, so nothing retires the old socket.
    it(`running worker, configure() to ${what}`, async () => {
      const { c, ws, w } = await openWorker();
      c.configure({ config: { ...change, CAMUNDA_WORKER_TRANSPORT: 'rest' } as any });
      expect(w.transport).toBe('rest');
      expect(ws.closedWith).toBeUndefined();
      const before = backOff(c);
      pushJob(ws);
      expect(c.getBackpressureState()).toEqual(before);
    });
  }
});

describe('a job pushed by the current endpoint is a healthy activation', () => {
  const unrelated = { CAMUNDA_SDK_LOG_LEVEL: 'error' } as any;

  it('job stream', async () => {
    const { c, ws } = await openStream();
    c.configure({ config: unrelated });
    backOff(c);
    pushJob(ws);
    expectHealthy(c);
  });

  it('worker', async () => {
    const { c, ws } = await openWorker();
    c.configure({ config: unrelated });
    backOff(c);
    pushJob(ws);
    expectHealthy(c);
  });
});
