import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCamundaClient } from '../src';
import {
  type AuthBackoffConfig,
  AuthBackoffGate,
  authBackoffStep,
  cancelableProbe,
  INITIAL_AUTH_BACKOFF_STATE,
} from '../src/runtime/authBackoff';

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

  it('gate admits one probe at a time while rejected', () => {
    const g = new AuthBackoffGate();
    expect(g.admit(0)).toEqual({ ok: true, probe: false });
    g.onRejected(0, 401, false, cfg, () => 0);
    // A concurrent non-probe rejection does not advance the window.
    expect(g.onRejected(10, 401, false, cfg, () => 0).attempt).toBe(1);
    expect(g.admit(500).ok).toBe(false);
    expect(g.admit(1000)).toEqual({ ok: true, probe: true });
    expect(g.admit(1000).ok).toBe(false);
    g.onSuccess(1100, cfg, true);
    expect(g.admit(1100)).toEqual({ ok: true, probe: false });
  });
});

describe('job workers on one client against a 401 stub', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(statusFor: (call: number) => number) {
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
      config: { CAMUNDA_SDK_HTTP_RETRY_MAX_ATTEMPTS: 1 },
      env: {},
      fetch: fetchMock as any,
      random: { next: () => 0 },
      log: { level: 'info', transport },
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
