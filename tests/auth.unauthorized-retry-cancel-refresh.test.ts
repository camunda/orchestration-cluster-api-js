import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/** #1123: cancelling during the 401 refresh is not an unknown outcome (the 401 was an answer). */
describe('#1123: cancel during the 401 refresh', () => {
  const calls: Array<[string, (c: any) => any]> = [
    ['completeJob', (c) => c.completeJob({ jobKey: '2251799813685249', variables: {} })],
    ['failJob', (c) => c.failJob({ jobKey: '2251799813685249', retries: 0, errorMessage: 'x' })],
    ['throwJobError', (c) => c.throwJobError({ jobKey: '2251799813685249', errorCode: 'E' })],
    ['createProcessInstance', (c) => c.createProcessInstance({ processDefinitionId: 'p' })],
  ];
  for (const [name, call] of calls) {
    it(`${name}: reports a not-applied cancellation`, async () => {
      let sends = 0;
      const fetch = (async () => {
        sends++;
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
          CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1,
        } as any,
        env: {},
        fetch,
        log: { level: 'silent' },
      } as any);
      let p: any;
      c.onAuthHeaders(async (h: Record<string, string>, ctx?: { reason: string }) => {
        if (ctx) {
          p.cancel();
          await new Promise((r) => setTimeout(r, 5));
        }
        return h;
      });
      p = call(c);
      const err: any = await p.then(
        () => undefined,
        (e: unknown) => e
      );
      expect(sends).toBe(1);
      expect(err).toBeDefined();
      expect(err.outcomeUnknown).not.toBe(true);
    });
  }
});
