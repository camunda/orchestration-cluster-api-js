import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createCamundaClient } from '../src';
import { FakeWebSocket } from './falcon-fake-ws';

/**
 * Validation and preparation failures end an activation without running the handler.
 * Through JobWorker, each must: send exactly one failJob, count a completion only when the
 * broker confirms it, and release the slot (Falcon: one job credit) exactly once — and on
 * Falcon only after the failJob ack settles.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const urlOf = (i: unknown) =>
  typeof i === 'string' ? i : i instanceof URL ? i.href : (i as Request).url;

const throwingSchema = {
  safeParse() {
    throw new Error('boom');
  },
} as any;

const variants = [
  { name: 'invalid variables', cfg: { inputSchema: z.object({ n: z.number() }) } },
  { name: 'invalid custom headers', cfg: { customHeadersSchema: z.object({ h: z.number() }) } },
  { name: 'preparation error', cfg: { inputSchema: throwingSchema } },
];

beforeEach(() => vi.stubGlobal('WebSocket', FakeWebSocket));
afterEach(() => {
  FakeWebSocket.reset();
  vi.unstubAllGlobals();
});

describe('validation / preparation failure settles exactly once', () => {
  for (const v of variants) {
    for (const status of [204, 404] as const) {
      it(`falcon: ${v.name}, failJob ack ${status}`, async () => {
        const fetchMock = vi.fn(async (input: unknown) => {
          if (urlOf(input).endsWith('/v2/topology'))
            return json({ brokers: [], nano: { engine: 'nanobpmn', falconPath: '/falcon' } });
          return new Response(null, { status: 204 });
        });
        const c = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: 'http://nano:8080',
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_WORKER_TRANSPORT: 'falcon',
          } as any,
          fetch: fetchMock as any,
        });
        const handler = vi.fn();
        const w = c.createJobWorker({
          jobType: 'a',
          maxParallelJobs: 1,
          validateSchemas: true,
          ...v.cfg,
          jobHandler: handler as any,
        });
        const ws = await FakeWebSocket.next();
        ws.serverSend({ type: 'welcome' });
        await vi.waitFor(() => expect(ws.sentOfType('subscribe')).toHaveLength(1));
        ws.serverSend({
          type: 'job',
          job: {
            jobKey: '9',
            type: 'a',
            processInstanceKey: '1',
            retries: 3,
            variables: { n: 'x' },
            customHeaders: { h: 'x' },
          },
        });
        await vi.waitFor(() => expect(ws.sentOfType('failJob')).toHaveLength(1));
        await new Promise((r) => setTimeout(r, 20));
        expect(ws.sentOfType('jobCredits')).toEqual([]);
        ws.serverSend({ type: 'commandResult', corr: ws.sentOfType('failJob')[0].corr, status });
        await vi.waitFor(() => expect(ws.sentOfType('jobCredits')).toHaveLength(1));
        await new Promise((r) => setTimeout(r, 30));
        expect(ws.sentOfType('jobCredits')).toHaveLength(1);
        expect(ws.sentOfType('failJob')).toHaveLength(1);
        expect(w.completedJobs).toBe(status === 204 ? 1 : 0);
        expect(w.activeJobs).toBe(0);
        expect(handler).not.toHaveBeenCalled();
        c.stopAllWorkers();
      });
    }

    it(`rest: ${v.name}`, async () => {
      let served = false;
      const fails: string[] = [];
      const fetchMock = vi.fn(async (input: unknown) => {
        const url = urlOf(input);
        if (url.endsWith('/v2/jobs/activation')) {
          if (served) {
            await new Promise((r) => setTimeout(r, 20));
            return json({ jobs: [] });
          }
          served = true;
          return json({
            jobs: [
              {
                jobKey: '9',
                type: 'a',
                processInstanceKey: '1',
                processDefinitionKey: '1',
                elementInstanceKey: '1',
                retries: 3,
                deadline: 1,
                worker: 'w',
                elementId: 'e',
                processDefinitionId: 'p',
                processDefinitionVersion: 1,
                tenantId: '<default>',
                variables: { n: 'x' },
                customHeaders: { h: 'x' },
                kind: 'BPMN_ELEMENT',
                listenerEventType: 'UNSPECIFIED',
              },
            ],
          });
        }
        if (url.includes('/failure')) fails.push(url);
        return new Response(null, { status: 204 });
      });
      const c = createCamundaClient({
        config: { CAMUNDA_REST_ADDRESS: 'http://c8:8080', CAMUNDA_AUTH_STRATEGY: 'NONE' } as any,
        fetch: fetchMock as any,
      });
      const handler = vi.fn();
      const w = c.createJobWorker({
        jobType: 'a',
        maxParallelJobs: 1,
        validateSchemas: true,
        ...v.cfg,
        jobHandler: handler as any,
      });
      await vi.waitFor(() => expect(w.completedJobs).toBe(1));
      await new Promise((r) => setTimeout(r, 30));
      expect(fails).toHaveLength(1);
      expect(w.completedJobs).toBe(1);
      expect(w.activeJobs).toBe(0);
      expect(handler).not.toHaveBeenCalled();
      c.stopAllWorkers();
    });
  }
});
