import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import type { Clock } from '../src/runtime/clock';
import { withUnauthorizedRetry } from '../src/runtime/unauthorizedRetry';

/** #1123 hardening: body retention, header normalisation and lease fencing of the resend. */

describe('#1123: retry body retention', () => {
  const opts = {
    enabled: () => true,
    isCurrent: () => true,
    refresh: async () => ({ Authorization: 'Bearer fresh' }),
  };

  it('does not tee or retry a streaming (non-JSON) upload', async () => {
    const { markSdkAuthorized } = await import('../src/runtime/unauthorizedRetry');
    const calls: Request[] = [];
    const f = withUnauthorizedRetry(async (r: Request) => {
      calls.push(r);
      return new Response(null, { status: 401 });
    }, opts);
    const form = new FormData();
    form.append('f', new Blob(['x'.repeat(1000)]), 'a.bpmn');
    const req = new Request('https://api.test/v2/deployments', {
      method: 'POST',
      body: form,
      headers: { Authorization: 'Bearer old' },
    });
    markSdkAuthorized(req, 'Bearer old');
    const res = await f(req);
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it('cancels the spare body branch when no resend happens (success and transport error)', async () => {
    const { markSdkAuthorized } = await import('../src/runtime/unauthorizedRetry');
    for (const outcome of ['ok', 'throw'] as const) {
      let cancelled = false;
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{}'));
        },
        cancel() {
          cancelled = true;
        },
      });
      const req = new Request('https://api.test/v2/x', {
        method: 'POST',
        body,
        // @ts-expect-error node requires duplex for stream bodies
        duplex: 'half',
        headers: { Authorization: 'Bearer old', 'Content-Type': 'application/json' },
      });
      markSdkAuthorized(req, 'Bearer old');
      const f = withUnauthorizedRetry(async (r: Request) => {
        // The transport is done with its branch: the source is cancelled only once the spare is too.
        void r.body?.cancel();
        if (outcome === 'throw') throw new Error('boom');
        return new Response(null, { status: 204 });
      }, opts);
      await f(req).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 0));
      expect(cancelled, outcome).toBe(true);
    }
  });
});

describe('#1123: normalised Authorization header', () => {
  it('retries when the hook returns a value with surrounding whitespace', async () => {
    const sent: string[] = [];
    const client: any = createCamundaClient({
      fetch: (async (input: Request) => {
        const auth = input.headers.get('authorization') ?? '';
        sent.push(auth);
        const ok = auth === 'Bearer fresh';
        return new Response(JSON.stringify(ok ? { brokers: [], clusterSize: 1 } : {}), {
          status: ok ? 200 : 401,
          headers: { 'content-type': 'application/json' },
        });
      }) as any,
      config: {
        CAMUNDA_REST_ADDRESS: 'https://api.test',
        CAMUNDA_AUTH_STRATEGY: 'BEARER',
        CAMUNDA_BEARER_TOKEN: 'tok',
        CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: '1',
      } as any,
    });
    client.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => ({
      ...h,
      Authorization: ctx ? ' Bearer fresh ' : 'Bearer old ',
    }));
    await client.getTopology();
    expect(sent).toEqual(['Bearer old', 'Bearer fresh']);
  });
});

describe('#1123: a first-attempt 401 resend is fenced like a retry', () => {
  for (const command of ['fail', 'error'] as const) {
    it(`${command}: a refresh that crosses the lease cutoff does not resend`, async () => {
      let t = 0;
      const clock: Clock = {
        now: () => t,
        sleep: async (ms: number) => {
          t += Math.max(ms, 1);
        },
        deadline: (ms: number) => {
          const ac = new AbortController();
          const h = setTimeout(() => ac.abort(), ms);
          return { signal: ac.signal, dispose: () => clearTimeout(h) };
        },
      };
      const commandSends: string[] = [];
      let activated = false;
      const fetch = (async (input: Request) => {
        const url = input.url;
        if (/\/jobs\/activation\b/.test(url)) {
          const jobs = activated
            ? []
            : [
                {
                  jobKey: '2251799813685249',
                  type: 'test-task',
                  processInstanceKey: '2251799813685250',
                  processDefinitionKey: '2251799813685251',
                  bpmnProcessId: 'p',
                  processDefinitionVersion: 1,
                  elementId: 'task-1',
                  elementInstanceKey: '2251799813685252',
                  retries: 3,
                  deadline: 10_000,
                  variables: {},
                  customHeaders: {},
                  worker: 'w',
                  tenantId: '<default>',
                  jobLeaseToken: null,
                  kind: 'BPMN_ELEMENT',
                  listenerEventType: 'UNSPECIFIED',
                  rootProcessInstanceKey: null,
                  userTask: null,
                  tags: [],
                },
              ];
          activated = true;
          return new Response(JSON.stringify({ jobs }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        commandSends.push(input.headers.get('authorization') ?? '');
        return new Response(JSON.stringify({ title: 'x', status: 401 }), {
          status: 401,
          headers: { 'content-type': 'application/problem+json' },
        });
      }) as any;
      const c: any = createCamundaClient({
        config: {
          CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
          CAMUNDA_AUTH_STRATEGY: 'BEARER',
          CAMUNDA_BEARER_TOKEN: 'tok',
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
        } as any,
        env: {},
        fetch,
        clock,
        jobCommandRetry: { unfencedFailAndError: 'within-lease', leaseMarginMs: 2000 },
        log: { level: 'silent' },
      } as any);
      c.onAuthHeaders((h: Record<string, string>, ctx?: { reason: string }) => {
        // The refresh takes us past deadline - margin.
        if (ctx) t = 9_000;
        return { ...h, Authorization: ctx ? 'Bearer fresh' : 'Bearer old' };
      });
      const { jobs } = await c.activateJobs({
        type: 'test-task',
        maxJobsToActivate: 1,
        timeout: 10_000,
        worker: 'w',
      });
      const err: any = await (command === 'fail'
        ? jobs[0].fail({ errorMessage: 'x' })
        : jobs[0].error({ errorCode: 'E' })
      ).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(commandSends).toEqual(['Bearer old']);
      // The only transmitted attempt was answered 401 (not applied): the outcome is known.
      expect(err).toBeDefined();
      expect(err.outcomeUnknown).toBeUndefined();
    });
  }
});
