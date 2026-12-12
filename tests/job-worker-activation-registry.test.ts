import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { isJobDeadlineStale } from '../src/runtime/jobActions';

/**
 * The Promise JobWorker registers each activation in the process-wide lease registry, so
 * a timeout change sent directly through the client (not the job's own helper) invalidates
 * the activation's deadline — the same guarantee the Effect worker gives.
 */

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let seq = 0;
const nextKey = () => String(2251799813700000 + ++seq);

function setup(
  jobKey: string,
  handler: (c: any, j: any) => Promise<unknown>
): { w: any; seen: Promise<{ before: boolean; after: boolean }> } {
  let delivered = false;
  const fetch = vi.fn(async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.endsWith('/v2/jobs/activation')) {
      if (delivered) {
        await new Promise((r) => setTimeout(r, 20));
        return json({ jobs: [] });
      }
      delivered = true;
      return json({
        jobs: [
          {
            jobKey,
            type: 'a',
            processInstanceKey: '1',
            processDefinitionKey: '1',
            processDefinitionId: 'p',
            processDefinitionVersion: 1,
            elementId: 'e',
            elementInstanceKey: '1',
            worker: 'w',
            retries: 3,
            deadline: Date.now() + 3_600_000,
            variables: {},
            customHeaders: {},
            tenantId: '<default>',
            kind: 'BPMN_ELEMENT',
            listenerEventType: 'UNSPECIFIED',
          },
        ],
      });
    }
    void init;
    return new Response(null, { status: 204 });
  }) as any;
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_WORKER_TRANSPORT: 'rest',
    } as any,
    fetch,
    log: { level: 'error' },
  } as any);
  let resolve!: (v: { before: boolean; after: boolean }) => void;
  const seen = new Promise<{ before: boolean; after: boolean }>((r) => {
    resolve = r;
  });
  const w = c.createJobWorker({
    jobType: 'a',
    validateSchemas: false,
    jobHandler: async (j: any) => {
      const before = isJobDeadlineStale(j);
      await handler(c, j);
      const after = isJobDeadlineStale(j);
      resolve({ before, after });
      return j.complete();
    },
  } as any);
  return { w, seen };
}

describe('Promise JobWorker activation registry', () => {
  let w: any;
  afterEach(() => w?.stop());

  it('a direct client.updateJob timeout change invalidates the activation deadline', async () => {
    const key = nextKey();
    const s = setup(key, (c, j) => c.updateJob({ jobKey: j.jobKey, changeset: { timeout: 1000 } }));
    w = s.w;
    expect(await s.seen).toEqual({ before: false, after: true });
  });

  it('a timeout-changing batch update invalidates the activation deadline', async () => {
    const key = nextKey();
    const s = setup(key, (c) =>
      c
        .updateJobsBatchOperation({ filter: {}, changeset: { timeout: 1000 } } as any)
        .catch(() => undefined)
    );
    w = s.w;
    expect(await s.seen).toEqual({ before: false, after: true });
  });
});
