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
        yield* camunda.updateJob({ jobKey: '1', changeset: { retries: 2, timeout: null } } as any);
      })
    );
    expect(calls.updateJob?.length).toBe(3);
    expect(calls.completeJob?.length).toBe(1);
    const opts = calls.completeJob?.[0] as { jobCommandRetry?: { deadline?: unknown } };
    expect(opts?.jobCommandRetry?.deadline).toBe(DEADLINE);
  });
});

describe('a timeout change on another active job invalidates that job only', () => {
  it("job 1's handler shortening job 2's timeout drops job 2's deadline", async () => {
    const calls = await capturedOptions(
      (job) =>
        Effect.gen(function* () {
          const camunda = yield* CamundaEffect;
          if (String(job.jobKey) === '1') {
            // Both jobs are active (registered) by the time the clock reaches 1ms.
            yield* Effect.sleep('1 milli');
            yield* camunda.updateJob({ jobKey: '2', changeset: { timeout: 1000 } } as any);
            return;
          }
          // Job 2 acknowledges only after job 1 changed its timeout.
          yield* Effect.sleep('2 millis');
          return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
        }),
      ['1', '2']
    );
    expect(calls['completeJob:1']?.length).toBe(1);
    expect((calls['completeJob:1']?.[0] as any)?.jobCommandRetry?.deadline).toBe(DEADLINE);
    expect(calls['failJob:2']?.length).toBe(1);
    const opts = calls['failJob:2']?.[0] as { jobCommandRetry?: { deadline?: unknown } };
    expect(opts?.jobCommandRetry).toBeDefined();
    expect(opts?.jobCommandRetry).not.toHaveProperty('deadline');
  });
});

describe('the active-job registry covers the whole batch and each execution', () => {
  it('an immediate update hits a same-batch job whose handler has not started', async () => {
    // concurrency 1: job 2 is still queued when job 1 shortens its timeout.
    const calls = await capturedOptions(
      (job) =>
        Effect.gen(function* () {
          const camunda = yield* CamundaEffect;
          if (String(job.jobKey) === '1') {
            yield* camunda.updateJob({ jobKey: '2', changeset: { timeout: 1000 } } as any);
            return;
          }
          return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
        }),
      ['1', '2'],
      1
    );
    expect(calls['failJob:2']?.length).toBe(1);
    const opts = calls['failJob:2']?.[0] as { jobCommandRetry?: { deadline?: unknown } };
    expect(opts?.jobCommandRetry).toBeDefined();
    expect(opts?.jobCommandRetry).not.toHaveProperty('deadline');
  });

  it('concurrent executions of one loop Effect keep separate registries', async () => {
    const failOpts: Record<string, unknown[]> = {};
    const mkClient = (tag: string, keys: string[]) => {
      let served = false;
      const noop = () => Effect.void;
      const methods: Record<string, unknown> = {
        activateJobs: () =>
          Effect.sync(() => {
            if (served) return { jobs: [] };
            served = true;
            return {
              jobs: keys.map(
                (jobKey) =>
                  ({
                    jobKey,
                    type: 'test-job',
                    retries: 3,
                    deadline: DEADLINE,
                    jobLeaseToken: null,
                    variables: { tag },
                    customHeaders: {},
                    processInstanceKey: '10',
                  }) as unknown as Job
              ),
            };
          }),
        completeJob: noop,
        throwJobError: noop,
        updateJob: noop,
        failJob: (body: { jobKey: unknown }, opts: unknown) =>
          Effect.sync(() => {
            const k = `${tag}:${String(body.jobKey)}`;
            failOpts[k] = [...(failOpts[k] ?? []), opts];
          }),
      };
      return new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient;
    };
    // A: job 1 waits until B has leased its own job 2, then shortens A's job 2.
    const loop = runWorkerLoop<void>({
      type: 'test-job',
      concurrency: 2,
      handler: ((job: Job) =>
        Effect.gen(function* () {
          const camunda = yield* CamundaEffect;
          const tag = (job.variables as { tag: string }).tag;
          if (tag === 'A' && String(job.jobKey) === '1') {
            yield* Effect.sleep('1 milli');
            yield* camunda.updateJob({ jobKey: '2', changeset: { timeout: 1000 } } as any);
            return;
          }
          yield* Effect.sleep('2 millis');
          return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
        })) as any,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const a = yield* Effect.forkChild(
          loop.pipe(Effect.provide(Layer.succeed(CamundaEffect, mkClient('A', ['1', '2']))))
        );
        const b = yield* Effect.forkChild(
          loop.pipe(Effect.provide(Layer.succeed(CamundaEffect, mkClient('B', ['2']))))
        );
        yield* TestClock.adjust('10 millis');
        yield* Fiber.interrupt(a);
        yield* Fiber.interrupt(b);
      }).pipe(Effect.provide(TestClock.layer()))
    );
    const a2 = failOpts['A:2']?.[0] as { jobCommandRetry?: { deadline?: unknown } };
    const b2 = failOpts['B:2']?.[0] as { jobCommandRetry?: { deadline?: unknown } };
    expect(a2?.jobCommandRetry).toBeDefined();
    expect(a2?.jobCommandRetry).not.toHaveProperty('deadline');
    expect(b2?.jobCommandRetry?.deadline).toBe(DEADLINE);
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

describe('a timeout-changing batch update invalidates every active job', () => {
  it('drops the deadline of all active jobs; a non-timeout batch update keeps it', async () => {
    const calls = await capturedOptions(
      (job) =>
        Effect.gen(function* () {
          const camunda = yield* CamundaEffect;
          if (String(job.jobKey) === '1') {
            yield* Effect.sleep('1 milli');
            yield* camunda.updateJobsBatchOperation({
              filter: {},
              changeset: { retries: 1 },
            } as any);
            yield* camunda.updateJobsBatchOperation({
              filter: {},
              changeset: { timeout: 1000 },
            } as any);
            return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
          }
          yield* Effect.sleep('2 millis');
          return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
        }),
      ['1', '2']
    );
    expect(calls.updateJobsBatchOperation?.length).toBe(2);
    for (const key of ['1', '2']) {
      expect(calls[`failJob:${key}`]?.length).toBe(1);
      const opts = calls[`failJob:${key}`]?.[0] as { jobCommandRetry?: unknown };
      expect(opts?.jobCommandRetry).toBeDefined();
      expect(opts?.jobCommandRetry).not.toHaveProperty('deadline');
    }
  });
  it('a batch update without a timeout keeps the deadline', async () => {
    const calls = await capturedOptions(() =>
      Effect.gen(function* () {
        const camunda = yield* CamundaEffect;
        yield* camunda.updateJobsBatchOperation({ filter: {}, changeset: { retries: 1 } } as any);
      })
    );
    expect((calls.completeJob?.[0] as any)?.jobCommandRetry?.deadline).toBe(DEADLINE);
  });
});

describe('a timeout-changing batch update fences later activations', () => {
  it('jobs activated by a later poll after the batch was submitted omit the deadline', async () => {
    const calls: Record<string, unknown[]> = {};
    let poll = 0;
    let submitted = false;
    const mkJob = (jobKey: string) =>
      ({
        jobKey,
        type: 'test-job',
        retries: 3,
        deadline: DEADLINE,
        jobLeaseToken: null,
        variables: {},
        customHeaders: {},
        processInstanceKey: '10',
      }) as unknown as Job;
    const record = (name: string) => (body: unknown, opts?: unknown) =>
      Effect.sync(() => {
        const k = `${name}:${String((body as { jobKey?: unknown })?.jobKey)}`;
        calls[k] = [...(calls[k] ?? []), opts];
      });
    const methods: Record<string, unknown> = {
      activateJobs: () =>
        Effect.sync(() => {
          poll++;
          if (poll === 1) return { jobs: [mkJob('1')] };
          if (submitted && poll < 100 && !calls.served) {
            calls.served = [];
            return { jobs: [mkJob('2')] };
          }
          return { jobs: [] };
        }),
      completeJob: record('completeJob'),
      failJob: record('failJob'),
      throwJobError: record('throwJobError'),
      updateJobsBatchOperation: () =>
        Effect.sync(() => {
          submitted = true;
        }),
    };
    const client = new Proxy({}, { get: (_t, k) => methods[k as string] }) as CamundaEffectClient;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runWorkerLoop<void>({
            type: 'test-job',
            concurrency: 1,
            handler: ((job: Job) =>
              Effect.gen(function* () {
                const camunda = yield* CamundaEffect;
                if (String(job.jobKey) === '1') {
                  yield* camunda.updateJobsBatchOperation({
                    filter: {},
                    changeset: { timeout: 1000 },
                  } as any);
                  return;
                }
                return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
              })) as any,
          })
        );
        yield* TestClock.adjust('10 seconds');
        yield* Fiber.interrupt(fiber);
      }).pipe(
        Effect.provide(Layer.succeed(CamundaEffect, client)),
        Effect.provide(TestClock.layer())
      )
    );
    expect(calls['failJob:2']?.length).toBe(1);
    const opts = calls['failJob:2']?.[0] as { jobCommandRetry?: unknown };
    expect(opts?.jobCommandRetry).toBeDefined();
    expect(opts?.jobCommandRetry).not.toHaveProperty('deadline');
  });
});

describe('frozen or non-configurable clients do not break the update wrapper', () => {
  const variants: Array<[string, (m: Record<string, unknown>) => CamundaEffectClient]> = [
    ['Object.freeze()d client', (m) => Object.freeze({ ...m }) as unknown as CamundaEffectClient],
    [
      'client with non-configurable, non-writable update methods',
      (m) => {
        const c: Record<string, unknown> = { ...m };
        for (const k of ['updateJob', 'updateJobsBatchOperation']) {
          Object.defineProperty(c, k, { value: m[k], writable: false, configurable: false });
        }
        return c as unknown as CamundaEffectClient;
      },
    ],
  ];
  for (const [name, make] of variants) {
    for (const op of ['updateJob', 'updateJobsBatchOperation'] as const) {
      it(`${name}: handler using ${op} runs, completes, and is not marked defective`, async () => {
        let ran = false;
        const calls = await capturedOptions(
          () =>
            Effect.gen(function* () {
              const c = yield* CamundaEffect;
              const body =
                op === 'updateJob'
                  ? { jobKey: '1', changeset: { timeout: 5_000 } }
                  : { filter: {}, changeset: { timeout: 5_000 } };
              yield* (c[op] as (b: unknown) => Effect.Effect<unknown>)(body);
              ran = true;
            }),
          ['1'],
          1,
          make
        );
        expect(ran).toBe(true);
        expect(calls[op]).toHaveLength(1);
        expect(calls.completeJob).toHaveLength(1);
        expect(calls.failJob).toBeUndefined();
      });
    }
  }
});

describe('the update wrapper forwards to the real client', () => {
  class StatefulClient {
    #secret = 'hidden';
    cache: string | undefined;
    remember(v: string) {
      this.cache = v;
      return this.#secret;
    }
  }
  it('pass-through methods keep `this`, #private fields, writes and prototype on the client', async () => {
    let inst: StatefulClient | undefined;
    let seen: Record<string, unknown> = {};
    await capturedOptions(
      () =>
        Effect.gen(function* () {
          const c = (yield* CamundaEffect) as unknown as StatefulClient & Record<string, unknown>;
          const secret = c.remember('x');
          c.extra = 42;
          seen = {
            secret,
            cacheViaProxy: c.cache,
            isInstance: c instanceof StatefulClient,
            keys: Object.keys(c).includes('cache'),
          };
        }),
      ['1'],
      1,
      (m) => {
        inst = Object.assign(new StatefulClient(), m);
        return inst as unknown as CamundaEffectClient;
      }
    );
    expect(seen).toEqual({ secret: 'hidden', cacheViaProxy: 'x', isInstance: true, keys: true });
    expect(inst?.cache).toBe('x');
    expect((inst as unknown as Record<string, unknown>).extra).toBe(42);
  });
});

describe('pass-through methods keep their attached helpers', () => {
  it('own properties of client methods (e.g. search*.paginate) survive binding', async () => {
    let seen: Record<string, unknown> = {};
    await capturedOptions(
      () =>
        Effect.gen(function* () {
          const c = (yield* CamundaEffect) as unknown as Record<
            string,
            ((...a: unknown[]) => unknown) & { paginate?: () => unknown; tag?: string }
          >;
          seen = {
            page: c.searchThings.paginate?.(),
            tag: c.searchThings.tag,
            self: c.searchThings(),
          };
        }),
      ['1'],
      1,
      (m) => {
        const search = Object.assign(
          function (this: unknown) {
            return this === client;
          },
          {
            paginate: () => 'pages',
            tag: 't',
          }
        );
        const client: Record<string, unknown> = { ...m, searchThings: search };
        return client as unknown as CamundaEffectClient;
      }
    );
    expect(seen).toEqual({ page: 'pages', tag: 't', self: true });
  });
});

// A frozen or sealed activated job cannot carry a marker property: the stale-deadline
// bookkeeping lives in a side table, so a handler's timeout change still drops the
// deadline from that activation's fail/error commands.
describe('frozen or sealed jobs still lose their deadline after a timeout change', () => {
  const seals: Array<[string, (j: Job) => Job]> = [
    ['frozen', (j) => Object.freeze(j)],
    ['sealed', (j) => Object.seal(j)],
  ];
  for (const [name, seal] of seals) {
    it(`${name} job → failJob omits the deadline after updateJob changed the timeout`, async () => {
      const calls = await capturedOptions(
        () =>
          Effect.gen(function* () {
            const camunda = yield* CamundaEffect;
            yield* camunda.updateJob({ jobKey: '1', changeset: { timeout: 1000 } } as any);
            return yield* Effect.fail(new RetryableJobError({ message: 'retry' }));
          }),
        ['1'],
        1,
        (methods) => {
          const activate = methods.activateJobs as () => Effect.Effect<{ jobs: Job[] }>;
          const wrapped: Record<string, unknown> = {
            ...methods,
            activateJobs: () =>
              Effect.map(activate(), (r) => ({ jobs: r.jobs.map((j) => seal(j)) })),
          };
          return new Proxy({}, { get: (_t, k) => wrapped[k as string] }) as CamundaEffectClient;
        }
      );
      expect(calls.failJob?.length).toBe(1);
      const opts = calls.failJob?.[0] as { jobCommandRetry?: { deadline?: unknown } };
      expect(opts?.jobCommandRetry).toBeDefined();
      expect(opts?.jobCommandRetry).not.toHaveProperty('deadline');
    });
  }
});
