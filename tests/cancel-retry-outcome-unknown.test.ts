import { describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import { enrichActivatedJob } from '../src/runtime/jobActions';

/**
 * A retried non-job-command operation (here cancelProcessInstance via job.cancelWorkflow())
 * whose earlier attempt failed after it may have been sent (network error, no HTTP
 * response) has an unknown outcome even when a later attempt is answered with a
 * definitive rejection. The generic retry executor surfaces only the last error, so the
 * uncertainty must be carried onto it; otherwise the activation stays `terminal-sent` and
 * a later complete() is sent although the cancellation may already have applied.
 */
const raw = {
  jobKey: '2251799813685249',
  type: 't',
  processInstanceKey: '2251799813685250',
  processDefinitionKey: '1',
  bpmnProcessId: 'p',
  processDefinitionVersion: 1,
  elementId: 'e',
  elementInstanceKey: '2',
  retries: 3,
  deadline: '2099-01-01T00:00:00.000Z',
  variables: {},
  customHeaders: {},
  worker: 'w',
  tenantId: '<default>',
  jobLeaseToken: null,
} as any;
const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() } as any;

describe('cancellation uncertainty survives retries', () => {
  const firsts: Array<number | 'network'> = ['network', 500, 502, 504];
  for (const first of firsts)
    for (const finalStatus of [400, 503]) {
      it(`${first} then ${finalStatus}: later complete() is skipped`, async () => {
        const sent: string[] = [];
        let cancelAttempts = 0;
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (/\/cancellation$/.test(url)) {
            cancelAttempts++;
            sent.push('cancel');
            if (cancelAttempts === 1) {
              if (first === 'network') throw new TypeError('fetch failed');
              return new Response(JSON.stringify({ title: 'x', status: first }), {
                status: first,
                headers: { 'Content-Type': 'application/problem+json' },
              });
            }
            return new Response(JSON.stringify({ title: 'x', status: finalStatus }), {
              status: finalStatus,
              headers: { 'Content-Type': 'application/problem+json' },
            });
          }
          if (/\/completion$/.test(url)) sent.push('complete');
          return new Response(null, { status: 204 });
        });
        const client = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: finalStatus === 503 ? 2 : 3,
            CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: 1,
            CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: 2,
          } as any,
          fetch: fetchMock as any,
        });
        const job = enrichActivatedJob(raw, client, log);
        await expect(job.cancelWorkflow()).rejects.toBeTruthy();
        // A plain 5xx is not retried (only 429/503/backpressure are), so it is the final error.
        expect(cancelAttempts).toBe(first === 'network' ? 2 : 1);
        await job.complete().catch(() => undefined);
        expect(sent).toEqual(first === 'network' ? ['cancel', 'cancel'] : ['cancel']);
      });
    }
});
