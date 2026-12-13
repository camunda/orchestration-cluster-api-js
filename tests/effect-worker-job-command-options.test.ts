import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { CamundaEffect, type CamundaEffectClient } from '../src/effect';
import { type Job, RetryableJobError, runWorkerLoop, TerminalJobError } from '../src/effect-worker';
import { jobCommandCallOptions } from '../src/runtime/jobActions';
import { JOB_DEADLINE_STALE_PROBE } from '../src/runtime/retry';

// Every job command the Effect worker sends for an activated job (complete / fail /
// incident) must carry that job's lease deadline in its per-call OperationOptions, the
// same as the Promise worker's job actions. Without it, client-level `within-lease`
// never retries an unfenced fail/error whose outcome is unknown (issue #782).

const DEADLINE = 1_900_000_000_000;

type Path = 'complete' | 'fail' | 'incident';

async function capturedOptions(
  // Handlers may use the client (CamundaEffect) and surface its DomainError; the loop
  // provides CamundaEffect below, so the test accepts any error/requirement shape.
  handler: (job: Job) => Effect.Effect<void, any, any>,
  jobKeys: string[] = ['1'],
  concurrency: number = jobKeys.length,
  makeClient?: (methods: Record<string, unknown>) => CamundaEffectClient
): Promise<Record<string, unknown[]>> {
  const calls: Record<string, unknown[]> = {};
  let served = false;
  const record = (name: string) => (body: unknown, opts?: unknown) =>
    Effect.sync(() => {
      calls[name] = [...(calls[name] ?? []), opts];
      const key = (body as { jobKey?: unknown } | undefined)?.jobKey;
      if (key != null) {
        const k = `${name}:${String(key)}`;
        calls[k] = [...(calls[k] ?? []), opts];
      }
    });
  const methods: Record<string, unknown> = {
    publishMessage: record('publishMessage'),
    activateJobs: () =>
      Effect.sync(() => {
        if (served) return { jobs: [] };
        served = true;
        return {
          jobs: jobKeys.map(
            (jobKey) =>
              ({
                jobKey,
                type: 'test-job',
                retries: 3,
                deadline: DEADLINE,
                jobLeaseToken: null,
                variables: {},
                customHeaders: {},
                processInstanceKey: '10',
              }) as unknown as Job
          ),
        };
      }),
    completeJob: record('completeJob'),
    failJob: record('failJob'),
    throwJobError: record('throwJobError'),
    updateJob: record('updateJob'),
    updateJobsBatchOperation: record('updateJobsBatchOperation'),
  };
  // Same shape as the real `createCamundaEffectClient`: an empty-target Proxy whose
  // methods exist only through the `get` trap (an object spread would lose them).
  const client = makeClient
    ? makeClient(methods)
    : (new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient);
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        runWorkerLoop<void>({
          type: 'test-job',
          concurrency,
          handler: handler as (
            job: Job
          ) => Effect.Effect<void, RetryableJobError | TerminalJobError>,
        })
      );
      yield* TestClock.adjust('10 millis');
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(Layer.succeed(CamundaEffect, client)), Effect.provide(TestClock.layer()))
  );
  return calls;
}

const cases: Array<[Path | 'defect' | 'interrupt', string, () => Effect.Effect<void, any>]> = [
  ['complete', 'completeJob', () => Effect.void],
  ['fail', 'failJob', () => Effect.fail(new RetryableJobError({ message: 'retry' }))],
  [
    'incident',
    'throwJobError',
    () => Effect.fail(new TerminalJobError({ code: 'BOOM', message: 'terminal' })),
  ],
  // failJobOnDefect: an untyped handler defect.
  ['defect', 'failJob', () => Effect.die(new Error('bug'))],
  // releaseLease: the handler is still running when the worker is interrupted.
  ['interrupt', 'failJob', () => Effect.never],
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

// Unfenced retries are bounded by the activation's ORIGINAL deadline only. A newer
// activation of the same job key received by this worker supersedes the older one: its
// commands then carry no deadline and their within-lease retries stop.
describe('a newer activation of the same job key supersedes the older one', () => {
  it('the older activation omits the deadline and its stale probe fires; the newer keeps it', async () => {
    const calls: Array<{ handlerRun: number; opts: any }> = [];
    let polls = 0;
    let runs = 0;
    const job = (): Job =>
      ({
        jobKey: '1',
        type: 'test-job',
        retries: 3,
        deadline: DEADLINE,
        jobLeaseToken: null,
        variables: {},
        customHeaders: {},
        processInstanceKey: '10',
      }) as unknown as Job;
    const methods: Record<string, unknown> = {
      activateJobs: () =>
        Effect.sync(() => {
          polls++;
          return polls <= 2 ? { jobs: [job()] } : { jobs: [] };
        }),
      completeJob: (body: any, opts: any) =>
        Effect.sync(() => {
          calls.push({ handlerRun: body.variables.run, opts });
        }),
    };
    const client = new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runWorkerLoop<{ run: number }>({
            type: 'test-job',
            concurrency: 2,
            handler: () =>
              Effect.suspend(() => {
                const run = ++runs;
                // The first activation is still running when the second one arrives.
                return run === 1
                  ? Effect.as(Effect.sleep('1 second'), { run })
                  : Effect.succeed({ run });
              }),
          })
        );
        yield* TestClock.adjust('2 seconds');
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(Layer.succeed(CamundaEffect, client)),
        Effect.provide(TestClock.layer())
      )
    );
    const older = calls.find((c) => c.handlerRun === 1);
    const newer = calls.find((c) => c.handlerRun === 2);
    expect(older && newer).toBeTruthy();
    expect(newer?.opts.jobCommandRetry.deadline).toBe(DEADLINE);
    expect(older?.opts.jobCommandRetry).toBeDefined();
    expect(older?.opts.jobCommandRetry).not.toHaveProperty('deadline');
    expect(older?.opts.jobCommandRetry[JOB_DEADLINE_STALE_PROBE]()).toBe(true);
  });
});

describe('jobCommandCallOptions: the superseded probe is live', () => {
  it('a command keeps its original deadline until a newer activation arrives', () => {
    let superseded = false;
    const opts: any = jobCommandCallOptions({ deadline: DEADLINE }, undefined, () => superseded);
    expect(opts.jobCommandRetry.deadline).toBe(DEADLINE);
    expect(opts.jobCommandRetry[JOB_DEADLINE_STALE_PROBE]()).toBe(false);
    superseded = true;
    expect(opts.jobCommandRetry[JOB_DEADLINE_STALE_PROBE]()).toBe(true);
  });
});

// The same supersede invalidation applies on the defect (failJobOnDefect) and
// interruption (releaseLease) acknowledgement paths, not only on complete/fail/incident.
describe('a newer activation invalidates the deadline on the defect and interruption paths', () => {
  const run = async (older: Effect.Effect<never, never, never>) => {
    const fails: any[] = [];
    let polls = 0;
    let runs = 0;
    const job = (): Job =>
      ({
        jobKey: '1',
        type: 'test-job',
        retries: 3,
        deadline: DEADLINE,
        jobLeaseToken: null,
        variables: {},
        customHeaders: {},
        processInstanceKey: '10',
      }) as unknown as Job;
    const completes: any[] = [];
    const methods: Record<string, unknown> = {
      activateJobs: () =>
        Effect.sync(() => {
          polls++;
          return polls <= 2 ? { jobs: [job()] } : { jobs: [] };
        }),
      completeJob: (_b: unknown, opts: any) => Effect.sync(() => void completes.push(opts)),
      failJob: (_b: unknown, opts: any) => Effect.sync(() => void fails.push(opts)),
    };
    const client = new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runWorkerLoop<void>({
            type: 'test-job',
            concurrency: 2,
            handler: () => Effect.suspend(() => (++runs === 1 ? older : Effect.void)),
          })
        );
        yield* TestClock.adjust('2 seconds');
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(Layer.succeed(CamundaEffect, client)),
        Effect.provide(TestClock.layer())
      )
    );
    return { fails, completes };
  };

  const paths: Array<[string, Effect.Effect<never, never, never>]> = [
    ['defect', Effect.andThen(Effect.sleep('1 second'), Effect.die(new Error('bug')))],
    ['interrupt', Effect.never],
  ];
  for (const [path, older] of paths) {
    it(`${path}: older activation's failJob omits the deadline and its stale probe fires`, async () => {
      const { fails, completes } = await run(older);
      expect(completes).toHaveLength(1);
      expect(completes[0].jobCommandRetry.deadline).toBe(DEADLINE);
      expect(fails).toHaveLength(1);
      expect(fails[0].jobCommandRetry).toBeDefined();
      expect(fails[0].jobCommandRetry).not.toHaveProperty('deadline');
      expect(fails[0].jobCommandRetry[JOB_DEADLINE_STALE_PROBE]()).toBe(true);
    });
  }
});
