import { Effect, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { CamundaEffect, type CamundaEffectClient } from '../src/effect';
import { type Job, RetryableJobError, runWorkerLoop, TerminalJobError } from '../src/effect-worker';
import { JOB_LEASE_HANDLE, JobLeaseRegistry } from '../src/runtime/jobLeaseRegistry';

/** Simulates the client's activateJobs wrapper: registers every job at receipt. */
function registered<T extends object>(reg: JobLeaseRegistry, jobs: T[]): T[] {
  const attempt = reg.beginActivation('test-job');
  for (const j of jobs) reg.register(j, attempt);
  reg.endActivation(attempt, 'ok');
  return jobs;
}
const handleOf = (opts: any) => opts?.jobCommandRetry?.[JOB_LEASE_HANDLE];

// Every job command the Effect worker sends for an activated job (complete / fail /
// incident) must carry that job's activation handle (with its lease deadline) in its
// per-call OperationOptions, the same as the Promise worker's job actions. Without it, client-level `within-lease`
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
  const reg = new JobLeaseRegistry({ now: () => 0 });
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
          jobs: registered(
            reg,
            jobKeys.map(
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
            )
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

describe('Effect worker passes the activation handle to every job command', () => {
  for (const [path, op, handler] of cases) {
    it(`${path} → ${op} carries the activation handle and its deadline`, async () => {
      const calls = await capturedOptions(handler);
      expect(calls[op]?.length).toBe(1);
      expect(handleOf(calls[op]?.[0])?.deadlineMs).toBe(DEADLINE);
    });
  }
});

// A newer activation of the same job key received by the client supersedes the older one
// on the job-lease registry: the older activation's unfenced retries are fenced.
describe('a newer activation of the same job key supersedes the older one', () => {
  it('the older activation is fenced; the newer is not', async () => {
    const calls: Array<{ handlerRun: number; opts: any }> = [];
    const reg = new JobLeaseRegistry({ now: () => 0 });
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
          return polls <= 2 ? { jobs: registered(reg, [job()]) } : { jobs: [] };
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
    expect(handleOf(newer?.opts)?.deadlineMs).toBe(DEADLINE);
    expect(reg.isRetryFenced(handleOf(newer?.opts))).toBe(false);
    expect(reg.isRetryFenced(handleOf(older?.opts))).toBe(true);
  });
});

// The same supersede invalidation applies on the defect (failJobOnDefect) and
// interruption (releaseLease) acknowledgement paths, not only on complete/fail/incident.
describe('a newer activation invalidates the deadline on the defect and interruption paths', () => {
  const run = async (older: Effect.Effect<never, never, never>) => {
    const fails: any[] = [];
    const reg = new JobLeaseRegistry({ now: () => 0 });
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
          return polls <= 2 ? { jobs: registered(reg, [job()]) } : { jobs: [] };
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
    return { fails, completes, reg };
  };

  const paths: Array<[string, Effect.Effect<never, never, never>]> = [
    ['defect', Effect.andThen(Effect.sleep('1 second'), Effect.die(new Error('bug')))],
    ['interrupt', Effect.never],
  ];
  for (const [path, older] of paths) {
    it(`${path}: the older activation's failJob is fenced`, async () => {
      const { fails, completes, reg } = await run(older);
      expect(completes).toHaveLength(1);
      expect(reg.isRetryFenced(handleOf(completes[0]))).toBe(false);
      expect(fails).toHaveLength(1);
      expect(reg.isRetryFenced(handleOf(fails[0]))).toBe(true);
    });
  }
});
