import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import {
  isJobDeadlineStale,
  jobCommandCallOptions,
  markJobDeadlineStale,
  registerJobActivation,
  releaseJobActivation,
} from '../src/runtime/jobActions';

/**
 * An unfenced fail/error retry must never outlive the lease of the activation it belongs
 * to, nor act on a newer activation of the same job. The bookkeeping lives in side tables,
 * so frozen and sealed job objects are covered, and every client surface (here the
 * Promise client) reports timeout changes.
 */

const DEADLINE_IN = 3_600_000;
let seq = 0;
const nextKey = () => String(2251799813690000 + ++seq);

const job = (jobKey: string) => ({ jobKey, deadline: Date.now() + DEADLINE_IN, retries: 3 });

const reply = (status: number) =>
  new Response(status === 204 ? null : JSON.stringify({ title: 'X', status }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });

/** A server whose first failJob answers 504 (unknown outcome); later ones 204. */
function makeServer() {
  const s = {
    failSends: 0,
    updates: 0,
    firstFailAnswered: undefined as unknown as Promise<void>,
    fetch: undefined as unknown as typeof fetch,
  };
  let answered!: () => void;
  s.firstFailAnswered = new Promise<void>((r) => {
    answered = r;
  });
  s.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (req?.method ?? init?.method ?? 'GET').toUpperCase();
    if (/\/jobs\/\d+\/failure$/.test(url)) {
      s.failSends++;
      if (s.failSends === 1) {
        queueMicrotask(answered);
        return reply(504);
      }
      return reply(204);
    }
    if (/\/jobs\/\d+$/.test(url) && method === 'PATCH') {
      s.updates++;
      return reply(204);
    }
    return reply(204);
  }) as typeof fetch;
  return s;
}

function newClient(server: { fetch: typeof fetch }) {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1000,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 1000,
      CAMUNDA_JOB_COMMAND_RETRY_UNFENCED: 'within-lease',
    } as any,
    env: {},
    fetch: server.fetch,
    log: { level: 'error' },
  } as any);
}

/**
 * Send an unfenced failJob for `j` that gets an unknown outcome (504), run `during` while
 * the within-lease retry backs off, then let the backoff elapse. Returns the server.
 */
async function failWithPendingRetry(j: object & { jobKey: string }, during: () => Promise<void>) {
  const server = makeServer();
  const client = newClient(server);
  const pending = client
    .failJob(
      { jobKey: j.jobKey, retries: 2, errorMessage: 'x' } as any,
      jobCommandCallOptions(j as any)
    )
    .then(
      () => 'resolved',
      (e: any) => e
    );
  await server.firstFailAnswered;
  await during.call(null).then(() => {});
  // The retry backoff elapses (fake timers): a still-valid retry would now be sent.
  await vi.advanceTimersByTimeAsync(5_000);
  await pending;
  return { server, client };
}

describe('within-lease retries are fenced to their activation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('control: an untouched activation retries the unknown-outcome failJob', async () => {
    const j = job(nextKey());
    registerJobActivation(j);
    const { server } = await failWithPendingRetry(j, async () => {});
    expect(server.failSends).toBe(2);
    releaseJobActivation(j);
  });

  const seals: Array<[string, <T extends object>(o: T) => T]> = [
    ['frozen', (o) => Object.freeze(o)],
    ['sealed', (o) => Object.seal(o)],
    ['non-extensible', (o) => Object.preventExtensions(o)],
  ];
  for (const [name, seal] of seals) {
    it(`a ${name} job with a shortened timeout cancels the pending retry`, async () => {
      const j = seal(job(nextKey()));
      registerJobActivation(j);
      expect(isJobDeadlineStale(j)).toBe(false);
      const { server } = await failWithPendingRetry(j, async () => {
        markJobDeadlineStale(j);
      });
      expect(isJobDeadlineStale(j)).toBe(true);
      expect(server.failSends).toBe(1);
      releaseJobActivation(j);
    });

    it(`a ${name} job: a Promise-client updateJob timeout change cancels the pending retry`, async () => {
      const j = seal(job(nextKey()));
      registerJobActivation(j);
      const server = makeServer();
      const client = newClient(server);
      const pending = client
        .failJob(
          { jobKey: j.jobKey, retries: 2, errorMessage: 'x' } as any,
          jobCommandCallOptions(j as any)
        )
        .catch((e: any) => e);
      await server.firstFailAnswered;
      await client.updateJob({ jobKey: j.jobKey, changeset: { timeout: 1000 } } as any);
      expect(server.updates).toBe(1);
      expect(isJobDeadlineStale(j)).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      await pending;
      expect(server.failSends).toBe(1);
      releaseJobActivation(j);
    });
  }

  it('a Promise-client batch timeout update cancels the pending retry', async () => {
    const j = Object.freeze(job(nextKey()));
    registerJobActivation(j);
    const { server } = await failWithPendingRetry(j, async () => {
      const c = newClient(makeServer());
      await c.updateJobsBatchOperation({
        filter: { type: 'x' },
        changeset: { timeout: 1000 },
      } as any);
    });
    expect(server.failSends).toBe(1);
    releaseJobActivation(j);
  });

  it('an updateJob without a timeout keeps the retry', async () => {
    const j = job(nextKey());
    registerJobActivation(j);
    const { server } = await failWithPendingRetry(j, async () => {
      const c = newClient(makeServer());
      await c.updateJob({ jobKey: j.jobKey, changeset: { retries: 1 } } as any);
    });
    expect(server.failSends).toBe(2);
    releaseJobActivation(j);
  });

  it('a re-activation of the job drops the old activation retry and leaves the new one intact', async () => {
    const key = nextKey();
    const old = job(key);
    registerJobActivation(old);
    const fresh = job(key);
    const { server } = await failWithPendingRetry(old, async () => {
      registerJobActivation(fresh);
    });
    expect(server.failSends).toBe(1);
    expect(isJobDeadlineStale(old)).toBe(true);
    // The new activation keeps its own deadline, and releasing the old one later does
    // not unregister it.
    releaseJobActivation(old);
    expect(isJobDeadlineStale(fresh)).toBe(false);
    expect(jobCommandCallOptions(fresh as any).jobCommandRetry?.deadline).toBe(fresh.deadline);
    releaseJobActivation(fresh);
  });

  it('a timeout change for the new activation does not need the old one, and vice versa', async () => {
    const key = nextKey();
    const old = job(key);
    registerJobActivation(old);
    const fresh = job(key);
    registerJobActivation(fresh);
    // Re-registering the old activation (e.g. its handler starting late) must not
    // supersede the newer one.
    registerJobActivation(old);
    expect(isJobDeadlineStale(fresh)).toBe(false);
    expect(isJobDeadlineStale(old)).toBe(true);
    releaseJobActivation(fresh);
  });
});
