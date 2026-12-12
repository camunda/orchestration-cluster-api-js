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
  handler: () => Effect.Effect<void, RetryableJobError | TerminalJobError>
): Promise<Record<string, unknown[]>> {
  const calls: Record<string, unknown[]> = {};
  let served = false;
  const record = (name: string) => (_body: unknown, opts?: unknown) =>
    Effect.sync(() => {
      calls[name] = [...(calls[name] ?? []), opts];
    });
  const client = {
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
  } as unknown as CamundaEffectClient;
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop<void>({ type: 'test-job', concurrency: 1, handler })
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
