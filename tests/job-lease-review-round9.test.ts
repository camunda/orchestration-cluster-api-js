import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * Issue #1025 — job-lease registry review round 9 (PR #1088). Defect class: the outgoing payload
 * of a lease-tracked operation or job command aliases caller-owned (nested) data, so a caller
 * mutation during an asynchronous wait (validation, send gate, backpressure) sends a request that
 * differs from the one the lease bookkeeping tracked.
 */

function client(fetchImpl: typeof fetch) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://a.example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_VALIDATION: 'req:none,res:none',
    } as any,
    env: {},
    fetch: fetchImpl,
    log: { level: 'silent' },
  } as any) as any;
}

async function sentBody(
  run: (c: any) => Promise<unknown>,
  mutate: () => void,
  reply: () => Response
) {
  let body: unknown;
  const c = client((async (i: RequestInfo | URL, init?: RequestInit) => {
    const raw = init?.body ?? (i instanceof Request ? await i.clone().text() : undefined);
    body = typeof raw === 'string' && raw ? JSON.parse(raw) : raw;
    return reply();
  }) as typeof fetch);
  const p = run(c);
  mutate();
  await p.catch(() => {});
  return body;
}

const noContent = () => new Response(null, { status: 204 });

describe('outgoing payload is snapshotted at invocation', () => {
  it('activateJobs: changing type while the call is pending does not change the sent type', async () => {
    const input: any = { type: 'A', maxJobsToActivate: 1, timeout: 60_000 };
    const body: any = await sentBody(
      (c) => c.activateJobs(input),
      () => {
        input.type = 'B';
      },
      () =>
        new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    expect(body.type).toBe('A');
  });

  it('updateJob: adding changeset.timeout while pending is not sent', async () => {
    const input: any = { jobKey: '1', changeset: { retries: 2 } };
    const body: any = await sentBody(
      (c) => c.updateJob(input),
      () => {
        input.changeset.timeout = 5;
      },
      noContent
    );
    expect(body.changeset).toEqual({ retries: 2 });
  });

  it('completeJob: mutating nested variables while pending is not sent', async () => {
    const input: any = { jobKey: '1', variables: { a: 1 } };
    const body: any = await sentBody(
      (c) => c.completeJob(input),
      () => {
        input.variables.a = 2;
      },
      noContent
    );
    expect(body.variables).toEqual({ a: 1 });
  });
});
