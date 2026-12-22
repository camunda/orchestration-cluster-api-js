import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import {
  AUTH_WAIT_RECHECK_MS,
  type AuthBackoffConfig,
  AuthBackoffGate,
  authBackoffGateFor,
  authBackoffStep,
  boundedAuthWait,
  cancelableProbe,
  INITIAL_AUTH_BACKOFF_STATE,
} from '../src/runtime/authBackoff';
import * as K from '../src/runtime/contractKernel';

/**
 * Client-scoped backoff for activations rejected with 401/403
 * (https://github.com/camunda/orchestration-cluster-api-js/issues/964).
 * Mirrors the planned conformance scenario `activate.auth-backoff`: N workers on
 * one client against a 401 stub send ≤ 1 activation per window, the window grows
 * to the ceiling, and resets on the first success.
 */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const cfg: AuthBackoffConfig = { minMs: 1000, maxMs: 8000, jitter: 'none', reminderMs: 60_000 };

describe('authBackoffStep (pure decision)', () => {
  it('does not fire a reminder when the clock moves backward', () => {
    const c = { ...cfg, reminderMs: 300_000 };
    const first = authBackoffStep(
      INITIAL_AUTH_BACKOFF_STATE,
      { type: 'rejected', now: 1_000_000, status: 401 },
      c
    );
    for (const back of [1, 1_000, 999_999]) {
      const d = authBackoffStep(
        first.state,
        { type: 'rejected', now: 1_000_000 - back, status: 401 },
        c
      );
      expect(d.logEdge).toBeNull();
    }
    const due = authBackoffStep(first.state, { type: 'rejected', now: 1_300_000, status: 401 }, c);
    expect(due.logEdge).toBe('reminder');
  });

  it('keeps counting attempts past the kernel streak saturation', () => {
    let state = INITIAL_AUTH_BACKOFF_STATE;
    for (let i = 0; i < 150; i++) {
      state = authBackoffStep(state, { type: 'rejected', now: i * 10_000, status: 401 }, cfg).state;
    }
    expect(state.failures).toBe(150);
  });

  it('grows to the ceiling, logs enter once then reminders, recovers on success', () => {
    let state = INITIAL_AUTH_BACKOFF_STATE;
    const caps: number[] = [];
    const edges: unknown[] = [];
    let now = 0;
    for (let i = 0; i < 6; i++) {
      const d = authBackoffStep(state, { type: 'rejected', now, status: 401 }, cfg);
      caps.push(d.delay?.maxMs ?? -1);
      edges.push(d.logEdge);
      state = d.state;
      now += d.delay?.maxMs ?? 0;
    }
    expect(caps).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
    // enter at t=0; t=1000,3000,7000,15000,23000 are all < 60s → silent
    expect(edges).toEqual(['enter', null, null, null, null, null]);
    const late = authBackoffStep(state, { type: 'rejected', now: 70_000, status: 401 }, cfg);
    expect(late.logEdge).toBe('reminder');
    const ok = authBackoffStep(late.state, { type: 'success', now: 71_000 }, cfg);
    expect(ok.logEdge).toBe('recover');
    expect(ok.state).toEqual(INITIAL_AUTH_BACKOFF_STATE);
    expect(authBackoffStep(ok.state, { type: 'success', now: 72_000 }, cfg).logEdge).toBeNull();
  });

  it('every rejected window equals the kernel auth machine window (any base/cap)', () => {
    for (const [minMs, maxMs] of [
      [1000, 8000],
      [2000, 60_000],
      [3, 7],
      [1500, 1500],
      [700, 100_000],
    ]) {
      const c = { ...cfg, minMs, maxMs, jitter: 'none' as const };
      let state = INITIAL_AUTH_BACKOFF_STATE;
      let k = K.makeAuthBackoff({ baseMs: minMs, capMs: maxMs, reminderMs: c.reminderMs });
      let now = 0;
      for (let i = 0; i < 12; i++) {
        const d = authBackoffStep(state, { type: 'rejected', now, status: 401 }, c);
        const r = K.authStep(k, 'rejected', now);
        k = r.state;
        expect(d.delay).toEqual({ minMs: r.output.waitMs, maxMs: r.output.waitMs });
        state = d.state;
        now += r.output.waitMs;
      }
    }
  });

  it.each([0, 0.5, -1, Number.NaN])(
    'floor %s falls back to the default so the cap is never 0',
    (minMs) => {
      const ev = { type: 'rejected' as const, now: 0, status: 401 };
      for (const jitter of ['none', 'equal'] as const) {
        const d = authBackoffStep(INITIAL_AUTH_BACKOFF_STATE, ev, { ...cfg, minMs, jitter });
        expect(d.delay?.maxMs).toBe(2000);
        expect(d.delay?.minMs).toBeGreaterThan(0);
      }
    }
  );

  it('overrides above the kernel 10-minute limit are honoured (ceiling and reminder)', () => {
    const c = { ...cfg, minMs: 1_000_000, maxMs: 1_800_000, reminderMs: 1_200_000 };
    let state = INITIAL_AUTH_BACKOFF_STATE;
    const caps: number[] = [];
    const edges: unknown[] = [];
    let now = 0;
    for (let i = 0; i < 3; i++) {
      const d = authBackoffStep(state, { type: 'rejected', now, status: 401 }, c);
      caps.push(d.delay?.maxMs ?? -1);
      edges.push(d.logEdge);
      state = d.state;
      now += d.delay?.maxMs ?? 0;
    }
    expect(caps).toEqual([1_000_000, 1_800_000, 1_800_000]);
    // t=0 enter; t=1_000_000 < 1_200_000 silent; t=2_800_000 → reminder (not at 600_000 clamp)
    expect(edges).toEqual(['enter', null, 'reminder']);
  });

  it('reminderMs 0 logs a reminder on every subsequent rejected probe', () => {
    const c = { ...cfg, reminderMs: 0 };
    let state = INITIAL_AUTH_BACKOFF_STATE;
    const edges: unknown[] = [];
    let now = 0;
    for (let i = 0; i < 4; i++) {
      const d = authBackoffStep(state, { type: 'rejected', now, status: 401 }, c);
      edges.push(d.logEdge);
      state = d.state;
      now += d.delay?.maxMs ?? 0;
    }
    expect(edges).toEqual(['enter', 'reminder', 'reminder', 'reminder']);
  });

  it('reminderMs 0 does not remind when the clock rolls back past the last reminder', () => {
    const c = { ...cfg, reminderMs: 0 };
    let state = INITIAL_AUTH_BACKOFF_STATE;
    const edges: unknown[] = [];
    for (const now of [1000, 2000, 1500, 2500]) {
      const d = authBackoffStep(state, { type: 'rejected', now, status: 401 }, c);
      edges.push(d.logEdge);
      state = d.state;
    }
    expect(edges).toEqual(['enter', 'reminder', null, 'reminder']);
    // The worker-only reminder is tracked by the adapter, not written into kernel state.
    expect(state.lastLogAt).toBe(2500);
    expect(state.kernel?.lastLogMs).toBe(1000);
  });

  it('boundedAuthWait caps every auth sleep at the recheck interval', () => {
    expect(boundedAuthWait(300_000)).toBe(AUTH_WAIT_RECHECK_MS);
    expect(boundedAuthWait(200)).toBe(200);
    expect(boundedAuthWait(-5)).toBe(0);
    expect(boundedAuthWait(Number.NaN)).toBe(AUTH_WAIT_RECHECK_MS);
  });

  it('jitter kind shapes the delay range', () => {
    const s = INITIAL_AUTH_BACKOFF_STATE;
    const ev = { type: 'rejected' as const, now: 0, status: 403 };
    expect(authBackoffStep(s, ev, { ...cfg, jitter: 'equal' }).delay).toEqual({
      minMs: 500,
      maxMs: 1000,
    });
    expect(authBackoffStep(s, ev, { ...cfg, jitter: 'full' }).delay).toEqual({
      minMs: 0,
      maxMs: 1000,
    });
  });

  const t0 = { probe: false, epoch: 0 };
  const take = (g: AuthBackoffGate, now: number) => {
    const a = g.admit(now);
    if (!a.ok) throw new Error('not admitted');
    return a;
  };

  it('gate admits one probe at a time while rejected', () => {
    const g = new AuthBackoffGate();
    expect(g.admit(0)).toEqual({ ok: true, probe: false, epoch: 0 });
    g.onRejected(0, 401, t0, cfg, () => 0);
    // A concurrent non-probe rejection does not advance the window.
    expect(g.onRejected(10, 401, t0, cfg, () => 0).attempt).toBe(1);
    expect(g.admit(500).ok).toBe(false);
    const p = take(g, 1000);
    expect(p.probe).toBe(true);
    expect(g.admit(1000).ok).toBe(false);
    g.onSuccess(1100, cfg, p);
    expect(g.admit(1100)).toEqual({ ok: true, probe: false, epoch: 1 });
  });

  it('ignores a stale pre-recovery 401 (no new episode, no log)', () => {
    const g = new AuthBackoffGate();
    const early = take(g, 0); // in flight before the episode
    g.onRejected(0, 401, take(g, 0), cfg, () => 0);
    const p = take(g, 1000);
    expect(g.onSuccess(1000, cfg, p)).toBe('recover');
    const r = g.onRejected(1001, 401, early, cfg, () => 0);
    expect(r.logEdge).toBeNull();
    expect(g.rejected).toBe(false);
    // A stale success is ignored too.
    expect(g.onSuccess(1002, cfg, early)).toBeNull();
  });

  it('non-probe recovery invalidates an older probe; its late outcome does not steal the slot', () => {
    const g = new AuthBackoffGate();
    g.onRejected(0, 401, take(g, 0), cfg, () => 0);
    const oldProbe = take(g, 1000);
    const nonProbe = { probe: false, epoch: 0 };
    expect(g.onSuccess(1001, cfg, nonProbe)).toBe('recover');
    expect(g.probeInFlight).toBe(false);
    // New episode; its probe must be admitted on time despite the old probe.
    g.onRejected(1002, 401, take(g, 1002), cfg, () => 0);
    const newProbe = take(g, 2002);
    expect(newProbe.probe).toBe(true);
    // Old probe settles late: stale, must not free the new probe's slot.
    g.onOtherOutcome(oldProbe);
    g.onRejected(2003, 401, oldProbe, cfg, () => 0);
    expect(g.probeInFlight).toBe(true);
    expect(g.state.failures).toBe(1);
  });

  it('deadlines are inactive by default on clocks before the Unix epoch', () => {
    // No transient failure has happened, so retryAt / nextProbeAt must not act as
    // a deadline at 0: negative clocks (createTestClock({ start })) are valid.
    const g = new AuthBackoffGate();
    expect(g.admit(-20_000).ok).toBe(true);
    g.onRejected(-10_000, 401, take(g, -10_000), cfg, () => 0);
    expect(take(g, -9_000).probe).toBe(true);
    const fresh = new AuthBackoffGate();
    fresh.onRejected(-10_000, 401, take(fresh, -10_000), cfg, () => 0);
    expect(fresh.admit(-11_000).ok).toBe(false);
  });

  it('transient probe failure sets a shared retry deadline; cancel only frees the slot', () => {
    const g = new AuthBackoffGate();
    g.onRejected(0, 401, take(g, 0), cfg, () => 0);
    const p = take(g, 1000);
    g.onOtherOutcome(p, { now: 1000, retryInMs: 3000 });
    expect(g.admit(1000)).toEqual({ ok: false, waitMs: 3000 });
    const p2 = take(g, 4000);
    g.onOtherOutcome(p2);
    // The slot is free, but the admission restarted the window (kernel `probe`):
    // the next probe waits for it instead of going out at once.
    expect(g.probeInFlight).toBe(false);
    expect(g.admit(4000)).toEqual({ ok: false, waitMs: 1000 });
    expect(take(g, 5000).probe).toBe(true);
  });

  it('admission follows the kernel probe decision (traces/auth.json transient case)', () => {
    // Replays transient-error-during-auth-backoff: admit() must agree with the
    // kernel `probe` output (allowed / waitMs) at every probe step.
    const kcfg = { minMs: 2000, maxMs: 60000, jitter: 'none' as const, reminderMs: 0 };
    const g = new AuthBackoffGate();
    let k = K.authStep(K.makeAuthBackoff({ baseMs: 2000, capMs: 60000 }), 'rejected', 100).state;
    g.onRejected(100, 401, take(g, 100), kcfg, () => 0);
    const check = (now: number) => {
      const r = K.authStep(k, 'probe', now);
      k = r.state;
      const a = g.admit(now);
      expect(a.ok).toBe(r.output.probeAllowed);
      if (!a.ok) expect(a.waitMs).toBe(r.output.waitMs);
      expect(g.state.kernel?.windowStartMs).toBe(k.windowStartMs);
      return a;
    };
    const p = check(2100);
    if (!p.ok) throw new Error('not admitted');
    k = K.authStep(k, 'transientError', 2150).state;
    g.onOtherOutcome(p, { now: 2150, retryInMs: 0 });
    check(2200);
    check(4099);
    check(4100);
  });
});

describe('job workers on one client against a 401 stub', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(
    statusFor: (call: number) => number,
    rng: () => number = () => 0,
    level: 'info' | 'debug' = 'info'
  ) {
    let calls = 0;
    const times: number[] = [];
    const fetchMock = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (!String(url).includes('/jobs/activation')) return json(200, {});
      calls += 1;
      times.push(Date.now());
      const status = statusFor(calls);
      if (status === 200) return json(200, { jobs: [] });
      if (status === 0) throw new Error('connect ECONNREFUSED');
      return json(status, { title: 'Unauthorized', status, detail: 'nope' });
    });
    const logs: Array<{ level: string; args: any[] }> = [];
    const transport = (e: any) => logs.push({ level: e.level, args: e.args });
    const client = createCamundaClient({
      // No transport pool: its real-time reuse yield (#1158) is outside this test's fake clock.
      config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1, CAMUNDA_SDK_HTTP_MAX_CONNECTIONS: 0 },
      env: {},
      fetch: fetchMock as any,
      random: { next: rng },
      log: { level, transport },
    });
    return { client, fetchMock, times, logs, calls: () => calls };
  }

  const mk = (client: any, n: number, extra: Record<string, unknown> = {}) =>
    Array.from({ length: n }, (_, i) =>
      client.createJobWorker({
        jobType: `auth-${i}`,
        jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
        maxParallelJobs: 1,
        pollIntervalMs: 100,
        authFailureBackoffMinMs: 10_000,
        authFailureBackoffMaxMs: 40_000,
        authFailureBackoffJitter: 'none',
        ...extra,
      })
    );

  it('sends ≤ 1 activation per window, grows to the ceiling, resets on success, logs once', async () => {
    let healed = false;
    const h = setup(() => (healed ? 200 : 401));
    const N = 14;
    const workers = mk(h.client, N);
    await vi.advanceTimersByTimeAsync(0);
    // Requests already in flight when the episode starts may still land (≤ N).
    const initial = h.calls();
    expect(initial).toBeGreaterThanOrEqual(1);
    expect(initial).toBeLessThanOrEqual(N);
    const start = h.times[0];
    // Windows: 10s, 20s, 40s, 40s, 40s — one probe each, not N.
    await vi.advanceTimersByTimeAsync(150_000);
    const probes = h.times.slice(initial).map((t) => t - start);
    expect(probes).toEqual([10_000, 30_000, 70_000, 110_000, 150_000]);
    healed = true;
    await vi.advanceTimersByTimeAsync(40_000);
    // Probe at 190s succeeds; then all workers resume normal polling.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.calls()).toBeGreaterThan(initial + 6 + N);
    expect(h.times.filter((t) => t - start > 190_000).length).toBeGreaterThanOrEqual(N);

    const errs = h.logs.filter((l) => l.level === 'error');
    const rejected = errs.filter((l) => l.args.includes('activation.auth.rejected'));
    expect(rejected).toHaveLength(1);
    expect(errs.filter((l) => l.args.includes('activation.error'))).toHaveLength(0);
    const recovered = h.logs.filter(
      (l) => l.level === 'info' && l.args.includes('activation.auth.recovered')
    );
    expect(recovered).toHaveLength(1);
    expect(JSON.stringify(rejected)).not.toMatch(/secret|password/i);
    for (const w of workers) w.stop();
  });

  it('at defaults, probe gaps follow the kernel auth window (2s doubling to 60s, no jitter)', async () => {
    // A sub-one draw: either jitter mode would shorten the gap below the window.
    const h = setup(
      () => 401,
      () => 0.5
    );
    const [w] = Array.from({ length: 1 }, () =>
      (h.client as any).createJobWorker({
        jobType: 'auth-defaults',
        jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
        maxParallelJobs: 1,
        pollIntervalMs: 100,
      })
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(200_000);
    const gaps = h.times.slice(1).map((t, i) => t - h.times[i]);
    // Expected windows replayed from the kernel itself, not hand-coded.
    let k = K.makeAuthBackoff();
    const expected: number[] = [];
    let now = 0;
    for (let i = 0; i < 7; i++) {
      const r = K.authStep(k, 'rejected', now);
      k = r.state;
      expected.push(r.output.waitMs);
      now += r.output.waitMs;
    }
    // 182s of gaps fit in the 200s advance: require the complete sequence.
    expect(gaps).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    expect(gaps).toEqual(expected);
    w.stop();
  });

  it('recovery wakes workers sleeping in a long auth window within ~1s', async () => {
    let healed = false;
    const h = setup(() => (healed ? 200 : 401));
    const workers = mk(h.client, 3);
    await vi.advanceTimersByTimeAsync(0);
    const initial = h.calls();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.calls()).toBe(initial); // still inside the 10s window
    // Another activation recovers the episode (e.g. an in-flight success).
    healed = true;
    const g = authBackoffGateFor(h.client);
    g.onSuccess(Date.now(), cfg, { probe: false, epoch: g.epoch });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.calls()).toBeGreaterThanOrEqual(initial + 3);
    for (const w of workers) w.stop();
  });

  it('403 is classified as auth too', async () => {
    const h = setup(() => 403);
    const workers = mk(h.client, 3);
    await vi.advanceTimersByTimeAsync(0);
    const initial = h.calls();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.calls()).toBe(initial);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.calls()).toBe(initial + 1);
    for (const w of workers) w.stop();
  });

  it.each([503, 0])('status %s keeps the per-worker transient backoff', async (status) => {
    const h = setup(() => status);
    const workers = mk(h.client, 3, { pollBackoffMinMs: 1000, pollBackoffMaxMs: 30_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.calls()).toBe(3);
    // transient backoff attempt 1 with rng 0 → 500ms, per worker
    await vi.advanceTimersByTimeAsync(500);
    expect(h.calls()).toBe(6);
    expect(h.logs.filter((l) => l.args.includes('activation.auth.rejected')).length).toBe(0);
    for (const w of workers) w.stop();
  });

  // Interaction of the client-shared 401/403 window with the per-worker transient
  // (5xx / network) retry streak. Conformance case poll:auth-rejection-holds-transient-streak.
  it('auth rejection holds the transient streak and transients leave the auth window alone', async () => {
    const seq = [503, 0, 401, 503, 401, 200];
    const h = setup(
      (n) => seq[n - 1] ?? 200,
      () => 0,
      'debug'
    );
    const [w] = mk(h.client, 1, { pollBackoffMinMs: 1000, pollBackoffMaxMs: 30_000 });
    const g = authBackoffGateFor(h.client);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.calls()).toBe(3); // 503, network error, 401
    expect(g.state.failures).toBe(1);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(h.calls()).toBeGreaterThanOrEqual(6);
    const gaps = h.times.slice(1, 6).map((t, i) => t - h.times[i]);
    // rng 0 → transient attempt n waits 1000*2^(n-1)/2; auth windows 10s then 20s.
    // [503→1, net→2] 500, 1000; 401 → 10s auth window (not a transient retry).
    // The probe's 503 is transient attempt 3, but the probe admission restarted the
    // 10s auth window (kernel `probe`, traces/auth.json), so the next probe waits for
    // both: max(10s window, 2s retry) = 10s. 401 → auth window 20s: the 503 neither
    // reset (10s) nor advanced (40s) the auth window.
    expect(gaps).toEqual([500, 1000, 10_000, 10_000, 20_000]);
    // The transient streak is asserted on its own, so the longer auth wait cannot hide
    // a reset: the 401 neither reset (attempt 1, 500ms) nor advanced (attempt 4, 4000ms) it.
    const retries = h.logs.filter((l) => l.args.includes('activation.retry')).map((l) => l.args[1]);
    expect(retries).toEqual([
      { attempt: 1, retryInMs: 500 },
      { attempt: 2, retryInMs: 1000 },
      { attempt: 3, retryInMs: 2000 },
    ]);
    // The first success recovers both machines.
    expect(g.state).toEqual(INITIAL_AUTH_BACKOFF_STATE);
    const errs = h.logs.filter((l) => l.level === 'error');
    expect(errs.filter((l) => l.args.includes('activation.error'))).toHaveLength(3);
    expect(errs.filter((l) => l.args.includes('activation.auth.rejected'))).toHaveLength(1);
    w.stop();
  });

  it('a transient failure inside the auth window neither resets nor extends it', () => {
    const g = new AuthBackoffGate();
    g.adopt(cfg);
    g.onRejected(0, 401, g.admit(0) as any, cfg, () => 0); // window until 1000
    const before = { state: g.state, nextProbeAt: g.nextProbeAt };
    // A non-probe activation admitted before the episode fails transiently mid-window.
    g.onOtherOutcome({ ok: true, probe: false, epoch: g.epoch } as any, {
      now: 200,
      retryInMs: 500,
    });
    expect({ state: g.state, nextProbeAt: g.nextProbeAt }).toEqual(before);
    g.onOtherOutcome({ ok: true, probe: false, epoch: g.epoch } as any);
    expect({ state: g.state, nextProbeAt: g.nextProbeAt }).toEqual(before);
  });

  // Auth backoff vs transient retries, per transient kind (5xx and network error look
  // the same to the gate: an outcome reported with a transient retry delay).
  for (const kind of ['5xx', 'network error'] as const) {
    it(`a ${kind} during the auth backoff neither resets nor extends it; counters stay independent`, () => {
      const g = new AuthBackoffGate();
      g.adopt(cfg);
      g.onRejected(0, 401, g.admit(0) as any, cfg, () => 0); // window [0, 1000)
      const kernelBefore = g.state.kernel;
      // Non-probe transient mid-window: no auth state change at all.
      g.onOtherOutcome({ ok: true, probe: false, epoch: g.epoch } as any, {
        now: 300,
        retryInMs: 50,
      });
      expect(g.state.kernel).toEqual(kernelBefore);
      expect(g.state.failures).toBe(1);
      expect(g.nextProbeAt).toBe(1000);
      expect(g.retryAt).toBe(Number.NEGATIVE_INFINITY);
      expect(g.admit(999)).toEqual({ ok: false, waitMs: 1 }); // not shortened (no reset)
      // The probe fails transiently: only the separate retry deadline is set; the auth
      // streak and failure count are untouched (the transient counter lives in the worker).
      const p = g.admit(1000) as any;
      g.onOtherOutcome(p, { now: 1010, retryInMs: 200 });
      expect(g.state.failures).toBe(1);
      expect(g.state.kernel?.streak).toBe(kernelBefore?.streak);
      expect(g.retryAt).toBe(1210);
      // Next 401 doubles from the pre-transient window: neither reset to 1000 nor
      // advanced twice to 4000 by the transient.
      const p2 = g.admit(2000) as any;
      const r = g.onRejected(2000, 401, p2, cfg, () => 0);
      expect(r.waitMs).toBe(2000);
      expect(r.attempt).toBe(2);
      expect(g.retryAt).toBe(Number.NEGATIVE_INFINITY);
    });
  }

  it('the kernel decides in-window admission; transient deadline and clock rollback are held separately', () => {
    const g = new AuthBackoffGate();
    g.adopt(cfg);
    g.onRejected(0, 401, g.admit(0) as any, cfg, () => 0); // window [0, 1000)
    // In-window: the kernel probe decision denies with its remaining wait.
    expect(g.admit(400)).toEqual({ ok: false, waitMs: 600 });
    // Clock rollback before the window start is held, never read as a wrap.
    expect(g.admit(-50)).toMatchObject({ ok: false });
    // Window elapsed: the kernel admits the probe and restarts the window at admission.
    const p = g.admit(1000) as any;
    expect(p).toMatchObject({ ok: true, probe: true });
    expect(g.state.kernel?.windowStartMs).toBe(1000);
    // The probe fails transiently: the retry deadline holds others past the window end.
    g.onOtherOutcome(p, { now: 1100, retryInMs: 5000 });
    expect(g.admit(2500)).toEqual({ ok: false, waitMs: 3600 });
    expect(g.state.kernel?.streak).toBe(1);
    expect(g.admit(6100)).toMatchObject({ ok: true, probe: true });
  });

  it('a 401 is not retried by the HTTP transient retry policy', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (!String(url).includes('/jobs/activation')) return json(200, {});
      calls += 1;
      return json(401, { title: 'Unauthorized', status: 401, detail: 'nope' });
    });
    const client = createCamundaClient({
      config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 5 },
      env: {},
      fetch: fetchMock as any,
      random: { next: () => 0 },
      log: { level: 'silent' as any },
    });
    const [w] = mk(client, 1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toBe(1);
    w.stop();
  });
});

describe('client-level auth policy', () => {
  it('first registration fixes the policy; later conflicting settings are reported and ignored', () => {
    const g = new AuthBackoffGate();
    expect(g.adopt(cfg)).toEqual({ policy: cfg, conflict: false });
    const other = { ...cfg, maxMs: 300_000 };
    expect(g.adopt(other)).toEqual({ policy: cfg, conflict: true });
    expect(g.adopt({ ...cfg })).toEqual({ policy: cfg, conflict: false });
    // The window is the client policy's even when a probe reports another cfg.
    g.onRejected(0, 401, g.admit(0) as any, other, () => 0);
    for (let i = 1; i < 10; i++) {
      const t = g.nextProbeAt;
      const r = g.onRejected(t, 401, g.admit(t) as any, other, () => 0);
      expect(r.waitMs).toBeLessThanOrEqual(cfg.maxMs);
    }
  });
});

describe('mixed ordinary + threaded workers on one client against a 401 stub', () => {
  afterEach(() => vi.restoreAllMocks());

  it('share one gate: one probe per window across both kinds, coordinated recovery', async () => {
    let healed = false;
    let calls = 0;
    const rejectedAt: number[] = [];
    const fetchMock = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (!String(url).includes('/jobs/activation')) return json(200, {});
      calls += 1;
      if (healed) return json(200, { jobs: [] });
      rejectedAt.push(Date.now());
      return json(401, { title: 'Unauthorized', status: 401, detail: 'nope' });
    });
    const logs: Array<{ level: string; args: any[] }> = [];
    const client: any = createCamundaClient({
      config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1 },
      env: {},
      fetch: fetchMock as any,
      random: { next: () => 0 },
      log: { level: 'info', transport: (e: any) => logs.push({ level: e.level, args: e.args }) },
    });
    const common = {
      maxParallelJobs: 1,
      pollIntervalMs: 50,
      authFailureBackoffMinMs: 400,
      authFailureBackoffMaxMs: 400,
      authFailureBackoffJitter: 'none' as const,
    };
    const ordinary = client.createJobWorker({
      ...common,
      jobType: 'mixed-o',
      jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
    });
    const threaded = client.createThreadedJobWorker({
      ...common,
      jobType: 'mixed-t',
      threadPoolSize: 1,
      handlerModule: path.resolve(__dirname, 'fixtures', 'threaded-handler-complete.js'),
    });
    const conflicting = client.createJobWorker({
      ...common,
      authFailureBackoffMaxMs: 300_000,
      jobType: 'mixed-c',
      jobHandler: async () => 'JOB_ACTION_RECEIPT' as const,
    });
    try {
      // Real worker threads rule out fake timers, so every step waits for a
      // condition. The timeouts are safety nets only, not correctness signals.
      // The probe rate is checked as a lower bound on the gap between probes,
      // which a stalled event loop can only widen, never narrow.
      const wait = { timeout: 10_000, interval: 20 };
      // The three workers start together, so several rejections can land in
      // the startup burst before the gate closes. Only rejections after the
      // first window opened are probes; take those, never the burst.
      const probesAfterBurst = () => rejectedAt.filter((t) => t >= rejectedAt[0] + 390);
      await vi.waitFor(() => expect(probesAfterBurst().length).toBeGreaterThanOrEqual(3), wait);
      // Each probe re-opens the shared 400ms window, so successive probes
      // (across all three workers) are spaced by at least it.
      const probes = probesAfterBurst().slice(0, 3);
      for (let i = 1; i < probes.length; i++) {
        expect(probes[i] - probes[i - 1]).toBeGreaterThanOrEqual(390);
      }
      expect(authBackoffGateFor(client).policy?.maxMs).toBe(400);
      expect(logs.filter((l) => l.args.includes('worker.authBackoff.policyConflict'))).toHaveLength(
        1
      );
      expect(logs.filter((l) => l.args.includes('activation.auth.rejected'))).toHaveLength(1);
      healed = true;
      await vi.waitFor(() => {
        expect(authBackoffGateFor(client).rejected).toBe(false);
        expect(logs.filter((l) => l.args.includes('activation.auth.recovered'))).toHaveLength(1);
      }, wait);
      const before = calls;
      // all workers polling again (gate open: no more 401 spacing)
      await vi.waitFor(() => expect(calls).toBeGreaterThan(before + 3), wait);
      expect(logs.filter((l) => l.args.includes('activation.auth.recovered'))).toHaveLength(1);
    } finally {
      ordinary.stop();
      conflicting.stop();
      await threaded.stopGracefully({ waitUpToMs: 2000 });
    }
  }, 30_000);
});

describe('cancelableProbe', () => {
  it('cancel during refresh rejects at once and never starts the activation', async () => {
    let releaseRefresh: () => void = () => {};
    const refresh = () => new Promise<void>((r) => (releaseRefresh = r));
    const activate = vi.fn(() => Promise.resolve('jobs'));
    const p = cancelableProbe(refresh, activate);
    await Promise.resolve();
    p.cancel();
    await expect(p).rejects.toMatchObject({ name: 'CancelSdkError' });
    releaseRefresh();
    await new Promise((r) => setTimeout(r, 0));
    expect(activate).not.toHaveBeenCalled();
  });

  it('cancel during activation cancels the inner request and rejects at once', async () => {
    const innerCancel = vi.fn();
    const activate = () => {
      const pr = new Promise<string>(() => {}) as Promise<string> & { cancel: () => void };
      pr.cancel = innerCancel;
      return pr;
    };
    const p = cancelableProbe(() => undefined, activate);
    await new Promise((r) => setTimeout(r, 0));
    p.cancel();
    await expect(p).rejects.toMatchObject({ name: 'CancelSdkError' });
    expect(innerCancel).toHaveBeenCalledTimes(1);
  });
});
