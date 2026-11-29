import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';

/**
 * Client-level regression for the permit token handoff in
 * CamundaCore._invokeWithRetry: a request acquired while Unlimited (uncounted
 * token) that finalizes after the cap engages must not decrement the slot held
 * by a newer counted request — on either the success or the failure path.
 * Ordering is driven by controlled promises only; no timers or real waits.
 */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeClient(): any {
  return createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'https://example.com',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_BACKPRESSURE_PROFILE: 'BALANCED',
      CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX: 0,
    } as any,
  });
}

/** Start an op through the client; resolves `started` once the op body runs (permit acquired). */
function startOp(client: any, opId: string) {
  const started = deferred<void>();
  const body = deferred<string>();
  const result = client._invokeWithRetry(
    () => {
      started.resolve();
      return body.promise;
    },
    { opId, retryOverride: false }
  );
  return { started: started.promise, body, result: result as Promise<string> };
}

describe('CamundaCore permit handoff across the Unlimited→Capped transition', () => {
  for (const path of ['success', 'failure'] as const) {
    it(`an older Unlimited-era request finalizing on ${path} does not free a newer counted slot`, async () => {
      const client = makeClient();
      expect(client.getBackpressureState().permitsMax).toBeNull();

      // Older request acquires while Unlimited (uncounted token).
      const older = startOp(client, 'older');
      await older.started;
      expect(client.getBackpressureState().permitsCurrent).toBe(0);

      // A 429 engages the cap (new generation, occupancy reset to 0).
      await expect(
        client._invokeWithRetry(
          async () => {
            throw Object.assign(new Error('bp'), { status: 429 });
          },
          { opId: 'trigger', retryOverride: false }
        )
      ).rejects.toBeDefined();
      expect(client.getBackpressureState().permitsMax).not.toBeNull();
      expect(client.getBackpressureState().permitsCurrent).toBe(0);

      // Newer request takes a counted slot in the capped generation.
      const newer = startOp(client, 'newer');
      await newer.started;
      expect(client.getBackpressureState().permitsCurrent).toBe(1);

      // Older request finalizes after the newer one acquired.
      if (path === 'success') {
        older.body.resolve('old-ok');
        await expect(older.result).resolves.toBe('old-ok');
      } else {
        older.body.reject(Object.assign(new Error('boom'), { status: 500 }));
        await expect(older.result).rejects.toBeDefined();
      }
      // The newer request's slot is still held.
      expect(client.getBackpressureState().permitsCurrent).toBe(1);

      // Finalizing the newer request (same path) releases exactly its slot.
      if (path === 'success') {
        newer.body.resolve('new-ok');
        await expect(newer.result).resolves.toBe('new-ok');
      } else {
        newer.body.reject(Object.assign(new Error('boom'), { status: 500 }));
        await expect(newer.result).rejects.toBeDefined();
      }
      expect(client.getBackpressureState().permitsCurrent).toBe(0);
    });
  }
});
