import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { CamundaEffect, type CamundaEffectClient } from '../src/effect';
import { type Job, RetryableJobError, runWorkerLoop, TerminalJobError } from '../src/effect-worker';

// Every job command the Effect worker sends for an activated job (complete / fail /
// incident) must carry that job's lease deadline in its per-call OperationOptions, the
// same as the Promise worker's job actions. Without it, client-level `within-lease`
// never retries an unfenced fail/error whose outcome is unknown (issue #782).

const DEADLINE = 1_900_000_000_000;

type Path = 'complete' | 'fail' | 'incident';

async function capturedOptions(
  // Handlers may use the client (CamundaEffect) and surface its DomainError; the loop
  // provides CamundaEffect below, so the test accepts any error/requirement shape.
  handler: () => Effect.Effect<void, any, any>
): Promise<Record<string, unknown[]>> {
  const calls: Record<string, unknown[]> = {};
  let served = false;
  const record = (name: string) => (_body: unknown, opts?: unknown) =>
    Effect.sync(() => {
      calls[name] = [...(calls[name] ?? []), opts];
    });
  const methods: Record<string, unknown> = {
    publishMessage: record('publishMessage'),
    activateJobs: () =>
      Effect.sync(() => {
        if (served) return { jobs: [] };
        served = true;
        return {
          jobs: [
            {
              jobKey: '1',
              type: 'test-job',
              retries: 3,
              deadline: DEADLINE,
              jobLeaseToken: null,
              variables: {},
              customHeaders: {},
              processInstanceKey: '10',
            } as unknown as Job,
          ],
        };
      }),
    completeJob: record('completeJob'),
    failJob: record('failJob'),
    throwJobError: record('throwJobError'),
    updateJob: record('updateJob'),
  };
  // Same shape as the real `createCamundaEffectClient`: an empty-target Proxy whose
  // methods exist only through the `get` trap (an object spread would lose them).
  const client = new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient;
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop<void>({
          type: 'test-job',
          concurrency: 1,
          handler: handler as () => Effect.Effect<void, RetryableJobError | TerminalJobError>,
        })
      );
      yield* TestClock.adjust('1 milli');
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(Layer.succeed(CamundaEffect, client)), Effect.provide(TestClock.layer()))
  );
  return calls;
}

const cases: Array<[Path, string, () => Effect.Effect<void, any>]> = [
  ['complete', 'completeJob', () => Effect.void],
  ['fail', 'failJob', () => Effect.fail(new RetryableJobError({ message: 'retry' }))],
  [
    'incident',
    'throwJobError',
    () => Effect.fail(new TerminalJobError({ code: 'BOOM', message: 'terminal' })),
  ],
];

describe('Effect worker passes the job deadline to every job command', () => {
  for (const [path, op, handler] of cases) {
    it(`${path} → ${op} carries jobCommandRetry.deadline`, async () => {
      const calls = await capturedOptions(handler);
      expect(calls[op]?.length).toBe(1);
      const opts = calls[op]?.[0] as { jobCommandRetry?: { deadline?: unknown } } | undefined;
      expect(opts?.jobCommandRetry?.deadline).toBe(DEADLINE);
    });
  }
});

// A handler that changes its own job's timeout via `camunda.updateJob` makes the
// activation deadline stale, exactly as `job.modifyJobTimeout` does for the Promise
// worker: later job commands must not carry it (within-lease would otherwise retry an
// unknown-outcome fail/error against the old, possibly longer, lease).
describe('Effect worker drops the deadline after a handler timeout change', () => {
  const changeTimeout = (jobKey: string) =>
    Effect.gen(function* () {
      const camunda = yield* CamundaEffect;
      yield* camunda.updateJob({ jobKey, changeset: { timeout: 1000 } } as any);
    });
  for (const [path, op, handler] of cases) {
    it(`${path} → ${op} omits the deadline after updateJob changed the timeout`, async () => {
      const calls = await capturedOptions(
        () => Effect.flatMap(changeTimeout('1'), () => handler()) as any
      );
      expect(calls.updateJob?.length).toBe(1);
      // Exactly one acknowledgement with retry options present, so a missing call or
      // missing options can't masquerade as "deadline omitted".
      expect(calls[op]?.length).toBe(1);
      const opts = calls[op]?.[0] as { jobCommandRetry?: { deadline?: unknown } } | undefined;
      expect(opts?.jobCommandRetry).toBeDefined();
      expect(opts?.jobCommandRetry).not.toHaveProperty('deadline');
    });
  }
  it('an updateJob for another job or without a timeout keeps the deadline', async () => {
    const calls = await capturedOptions(() =>
      Effect.gen(function* () {
        const camunda = yield* CamundaEffect;
        yield* changeTimeout('2');
        yield* camunda.updateJob({ jobKey: '1', changeset: { retries: 2 } } as any);
      })
    );
    expect(calls.updateJob?.length).toBe(2);
    expect(calls.completeJob?.length).toBe(1);
    const opts = calls.completeJob?.[0] as { jobCommandRetry?: { deadline?: unknown } };
    expect(opts?.jobCommandRetry?.deadline).toBe(DEADLINE);
  });
});

describe('Effect worker keeps the whole client available to handlers', () => {
  it('other methods still work inside a handler (Proxy-backed client)', async () => {
    const calls = await capturedOptions(() =>
      Effect.gen(function* () {
        const camunda = yield* CamundaEffect;
        yield* camunda.publishMessage({ name: 'm', correlationKey: 'k' } as any);
      })
    );
    expect(calls.publishMessage?.length).toBe(1);
    expect(calls.completeJob?.length).toBe(1);
  });
});
