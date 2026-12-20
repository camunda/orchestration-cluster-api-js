import { describe, expect, it } from 'vitest';
import { createCamundaClient } from '../src';
import type { Clock } from '../src/runtime/clock';
import { JOB_LEASE_HANDLE } from '../src/runtime/jobLeaseRegistry';

/**
 * Issue #755 — a job-command retry belonging to one activation never affects a newer
 * activation of the same job.
 *
 * A fake clock drives a fake broker that models activations of one job. Activation 1
 * (token T1, deadline 3000) receives a command whose first attempt fails (503 not
 * applied, or 504 unknown outcome), and so does every attempt while activation 1 is
 * live. Retry backoff (5000 ms, clamped to the lease for within-lease retries) crosses
 * activation 1's lease; then either activation 2 exists (the job was re-activated with token T2) or
 * the lease merely expired. In every case the retry of activation 1 is dropped:
 *
 * - unfenced (no lease token) fail/error: the SDK drops the retry client-side, so no
 *   further request reaches the broker at all;
 * - fenced (lease token) complete/fail/error: the retry carries T1, which the broker
 *   rejects (409) for activation 2, so nothing is applied; the SDK treats the 409 as
 *   "superseded" and resolves.
 *
 * Either way the test asserts that no command for activation 1 reaches (is applied by)
 * the broker after activation 1 ended. Unfenced completeJob is out of scope: #744
 * deliberately keeps retrying it past expiry (at-least-once completion).
 */

type Command = 'complete' | 'fail' | 'error';
const PATHS: Record<Command, RegExp> = {
  complete: /\/jobs\/\d+\/completion$/,
  fail: /\/jobs\/\d+\/failure$/,
  error: /\/jobs\/\d+\/error$/,
};
const JOB_KEY = '2251799813685249';
const T1 = 'lease-activation-1';
const T2 = 'lease-activation-2';
const DEADLINE_1 = 3000;
const BACKOFF = 5000;

interface Activation {
  id: number;
  token: string;
  deadline: number;
}

/** Fake broker for one job, with activations and lease-token fencing. */
function makeBroker(command: Command, firstStatus: number, now: () => number) {
  const activations: Activation[] = [{ id: 1, token: T1, deadline: DEADLINE_1 }];
  const current = () => activations[activations.length - 1];
  const log = {
    /** Every command request: time, token sent, and the activation live at that moment. */
    requests: [] as { t: number; token?: string; live?: number }[],
    /** Commands the broker applied, and to which activation. */
    applied: [] as { activation: number; token?: string; t: number }[],
  };
  const reply = (status: number) =>
    new Response(status === 204 ? null : JSON.stringify({ title: 'X', status }), {
      status,
      headers: { 'Content-Type': 'application/problem+json' },
    });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!PATHS[command].test(url)) return reply(204);
    const text = req ? await req.clone().text() : typeof init?.body === 'string' ? init.body : '';
    const body = text ? JSON.parse(text) : {};
    const t = now();
    const act = current();
    const live = t < act.deadline ? act.id : undefined;
    log.requests.push({ t, token: body.jobLeaseToken, live });
    // While activation 1 is live, every attempt fails (not applied / unknown), so any
    // retry that is not dropped eventually runs after activation 1's lease ended.
    if (live === 1) return reply(firstStatus);
    if (body.jobLeaseToken != null && body.jobLeaseToken !== act.token) return reply(409);
    // Lease expired, job not yet re-activated: the engine keeps the timed-out job
    // ACTIVATABLE and still accepts a command for it (with the still-matching T1), so it
    // is applied to the expired activation 1 — permitted, it never touches activation 2.
    // Unfenced, or fenced with the live token: applied to the LIVE activation.
    log.applied.push({ activation: act.id, token: body.jobLeaseToken, t });
    return reply(204);
  }) as typeof fetch;
  const reactivate = () => activations.push({ id: 2, token: T2, deadline: now() + 60_000 });
  return { fetch: fetchImpl, log, activations, reactivate };
}

function fakeClock(onSleep: () => void) {
  const state = { t: 0 };
  const clock: Clock = {
    now: () => state.t,
    sleep: async (ms: number) => {
      await Promise.resolve();
      // Simulate a delayed wakeup: every backoff wakes past activation 1's lease while the
      // command is still pending, so a missing post-backoff cutoff sends a late request.
      state.t = Math.max(state.t + ms, DEADLINE_1);
      onSleep();
    },
    deadline: (ms: number) => {
      const ac = new AbortController();
      const h = setTimeout(() => ac.abort(), ms);
      return { signal: ac.signal, dispose: () => clearTimeout(h) };
    },
  };
  return { clock, state };
}

function send(c: any, command: Command, token: string | undefined, handle?: unknown) {
  const body = token ? { jobKey: JOB_KEY, jobLeaseToken: token } : { jobKey: JOB_KEY };
  const opts = {
    jobCommandRetry: {
      deadline: DEADLINE_1,
      ...(handle ? { [JOB_LEASE_HANDLE]: handle } : {}),
    },
  };
  return command === 'complete'
    ? c.completeJob(body, opts)
    : command === 'fail'
      ? c.failJob({ ...body, errorMessage: 'x' }, opts)
      : c.throwJobError({ ...body, errorCode: 'E' }, opts);
}

function run(command: Command, firstStatus: number, fenced: boolean, reactivated: boolean) {
  let broker!: ReturnType<typeof makeBroker>;
  const { clock, state } = fakeClock(() => {
    // The backoff crossed activation 1's lease; the broker may re-activate the job.
    if (reactivated && broker.activations.length === 1 && state.t >= DEADLINE_1) {
      broker.reactivate();
    }
  });
  broker = makeBroker(command, firstStatus, () => state.t);
  const c = createCamundaClient({
    config: {
      CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
      CAMUNDA_AUTH_STRATEGY: 'NONE',
      CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
      CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: BACKOFF,
      CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: BACKOFF,
    } as any,
    env: {},
    fetch: broker.fetch,
    clock,
    random: { next: () => 0.999 },
    jobCommandRetry: { unfencedFailAndError: 'within-lease', leaseMarginMs: 0 },
    log: { level: 'silent' },
  } as any);
  /** Let time pass beyond activation 1's lease (re-activating the job if the scenario says so). */
  const passLease = async () => {
    state.t = Math.max(state.t, DEADLINE_1 + 4 * BACKOFF);
    if (reactivated && broker.activations.length === 1) broker.reactivate();
    await new Promise((r) => setTimeout(r, 20));
  };
  return {
    broker,
    passLease,
    result: send(c, command, fenced ? T1 : undefined).then(
      (v: unknown) => ({ ok: true as const, v }),
      (e: any) => ({ ok: false as const, e })
    ),
  };
}

const CASES: { command: Command; fenced: boolean }[] = [
  { command: 'complete', fenced: true },
  { command: 'fail', fenced: true },
  { command: 'error', fenced: true },
  { command: 'fail', fenced: false },
  { command: 'error', fenced: false },
];

describe('job-command retry fencing: activation 1 never affects activation 2 (#755)', () => {
  for (const { command, fenced } of CASES) {
    for (const firstStatus of [503, 504]) {
      for (const reactivated of [true, false]) {
        const scenario = reactivated ? 'activation 2 exists' : "activation 1's lease expired";
        it(`${command} ${fenced ? 'with' : 'without'} a token, first ${firstStatus}: retry dropped once ${scenario}`, async () => {
          const { broker, passLease, result } = run(command, firstStatus, fenced, reactivated);
          const r = await result;
          // A within-lease retry may give up just before the lease ends; either way, let
          // activation 1's lease end (and activation 2 exist) before checking nothing more
          // is sent for activation 1.
          await passLease();

          // The first attempt went to activation 1 while it was live.
          expect(broker.log.requests[0]).toMatchObject({ t: 0, live: 1 });
          expect(broker.activations).toHaveLength(reactivated ? 2 : 1);

          // A command for activation 1 never reached activation 2. Without re-activation,
          // only a fenced command (T1) may be applied to the expired activation 1.
          expect(broker.log.applied.every((a) => a.activation === 1)).toBe(true);
          if (reactivated || !fenced) expect(broker.log.applied).toEqual([]);

          // Requests sent after activation 1's lease ended.
          const late = broker.log.requests.filter((q) => q.t >= DEADLINE_1);
          if (fenced) {
            // Fenced: any retry still carries activation 1's token (rejected by activation 2).
            expect(late.every((q) => q.token === T1)).toBe(true);
            expect(r.ok).toBe(true);
          } else {
            // Unfenced: the SDK drops the retry; nothing more reaches the broker.
            expect(late).toEqual([]);
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.e.status).toBe(firstStatus);
          }
        });
      }
    }
  }
});

describe('job-command retry fencing: the cutoff is re-checked after telemetry preprocessing (#755)', () => {
  // Telemetry (silly level) awaits a request-body preview before calling the transport.
  // Time passing in that gap must not let an unfenced retry cross activation 1's lease.
  for (const command of ['fail', 'error'] as const) {
    for (const firstStatus of [503, 504]) {
      it(`${command} without a token, first ${firstStatus}: lease ends during the body preview`, async () => {
        const state = { t: 0 };
        let starts = 0;
        const clock: Clock = {
          now: () => state.t,
          // A short backoff: the retry passes the cutoff check at the tracked fetch.
          sleep: async (ms: number) => {
            await Promise.resolve();
            state.t += Math.min(ms, 10);
          },
          deadline: (ms: number) => {
            const ac = new AbortController();
            const h = setTimeout(() => ac.abort(), ms);
            return { signal: ac.signal, dispose: () => clearTimeout(h) };
          },
        };
        const broker = makeBroker(command, firstStatus, () => state.t);
        const c = createCamundaClient({
          config: {
            CAMUNDA_REST_ADDRESS: 'http://localhost:8080',
            CAMUNDA_AUTH_STRATEGY: 'NONE',
            CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 4,
            CAMUNDA_SDK_HTTP_RETRY_BASE_DELAY_MS: BACKOFF,
            CAMUNDA_SDK_HTTP_RETRY_MAX_DELAY_MS: BACKOFF,
          } as any,
          env: {},
          fetch: broker.fetch,
          clock,
          random: { next: () => 0.999 },
          jobCommandRetry: { unfencedFailAndError: 'within-lease', leaseMarginMs: 0 },
          log: { level: 'silly', transport: () => {} },
          telemetry: {
            hooks: {
              // Runs after the body preview, before the transport: the retry's wait in
              // telemetry preprocessing crosses activation 1's lease.
              beforeRequest: () => {
                if (++starts > 1) state.t = Math.max(state.t, DEADLINE_1 + 1);
              },
            },
          },
        } as any);
        // An unknown-outcome retry needs an activation-bound handle (design 3.4): register
        // activation 1 on the client's lease registry and pass its handle, as a job object does.
        const reg = (c as any)._leaseRegistry;
        const attempt = reg.beginActivation('test-task');
        const handle = reg.register(
          { jobKey: JOB_KEY, type: 'test-task', deadline: DEADLINE_1 },
          attempt
        );
        reg.endActivation(attempt, 'ok');
        const r = await send(c, command, undefined, handle).then(
          (v: unknown) => ({ ok: true as const, v }),
          (e: any) => ({ ok: false as const, e })
        );
        expect(starts).toBeGreaterThan(1);
        expect(broker.log.requests.filter((q) => q.t >= DEADLINE_1)).toEqual([]);
        expect(broker.log.applied).toEqual([]);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.e.status).toBe(firstStatus);
      });
    }
  }
});
