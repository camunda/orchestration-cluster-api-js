import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import { _snapshotPayload } from '../src/runtime/camundaCore';

/**
 * Issue #1025 — review round 11 (PR #1088). Defect classes: (1) lease decisions that read
 * caller-owned input instead of the snapshot actually sent (the present-when response guard);
 * (2) a payload snapshot that falls back to caller-owned data; (3) an activation response that
 * cannot establish which jobs were activated treated as a known, successful outcome.
 */

function client(fetchImpl: typeof fetch, validation = 'req:none,res:none') {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://a.example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_VALIDATION: validation,
    } as any,
    env: {},
    fetch: fetchImpl,
    log: { level: 'silent' },
  } as any) as any;
}

const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });

describe('present-when guard reads the sent request', () => {
  it('withLease flipped to true after invocation does not reject a tokenless response', async () => {
    const c = client((async () =>
      json({
        jobs: [
          {
            jobKey: '1',
            type: 'A',
            processInstanceKey: '2',
            elementInstanceKey: '3',
            variables: {},
            customHeaders: {},
          },
        ],
      })) as typeof fetch);
    const input: any = { type: 'A', maxJobsToActivate: 1, timeout: 60_000, withLease: false };
    const p = c.activateJobs(input);
    input.withLease = true;
    const r = await p;
    expect(r.jobs).toHaveLength(1);
    expect(c._leaseRegistry._typeFenced('A')).toBe(false);
  });
});

describe('_snapshotPayload never returns caller-owned data', () => {
  it('rejects a cyclic payload', () => {
    const body: any = { jobKey: '1', changeset: {} };
    body.changeset.self = body;
    expect(() => _snapshotPayload(body)).toThrow(TypeError);
  });
  it('rejects a payload that serializes to nothing', () => {
    expect(() => _snapshotPayload({ toJSON: () => undefined })).toThrow(TypeError);
  });
  it('updateJob with a cyclic changeset rejects without sending', async () => {
    let sent = 0;
    const c = client((async () => {
      sent++;
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    const input: any = { jobKey: '1', changeset: { retries: 1 } };
    input.changeset.self = input.changeset;
    await expect(c.updateJob(input)).rejects.toThrow(TypeError);
    expect(sent).toBe(0);
  });
});

describe('activation without a jobs array is an unknown outcome', () => {
  for (const body of [{}, { jobs: null }, { jobs: {} }]) {
    it(`raises lost for ${JSON.stringify(body)}`, async () => {
      const c = client((async () => json(body)) as typeof fetch);
      await c.activateJobs({ type: 'A', maxJobsToActivate: 1, timeout: 60_000 }).catch(() => {});
      expect(c._leaseRegistry._typeFenced('A')).toBe(true);
    });
  }
  it('a jobs array is a known outcome', async () => {
    const c = client((async () => json({ jobs: [] })) as typeof fetch);
    await c.activateJobs({ type: 'A', maxJobsToActivate: 1, timeout: 60_000 });
    expect(c._leaseRegistry._typeFenced('A')).toBe(false);
  });
});
