/**
 * Client-scoped backoff for job activation rejected with 401/403.
 *
 * A rejected credential is not fixed by polling sooner; only a new credential
 * fixes it. Every job worker on one client shares a single "credentials rejected"
 * state, so a process with N job types sends one probe per backoff window
 * instead of N, backs off to a much longer ceiling than the transient-error
 * backoff in `pollBackoff.ts`, and logs once per rejected episode.
 *
 * The window itself comes from the contract kernel's auth machine
 * ({@link K.authStep}, decision `activate.auth-backoff`, ported from the Ada
 * `camunda_contract`): base 2000 ms doubling to 60000 ms, no jitter by default.
 * {@link authBackoffStep} only maps worker events onto kernel events and kernel
 * outputs onto a delay range and log edge; it computes no window of its own.
 * {@link AuthBackoffGate} is the thin, impure per-client holder the workers consult.
 */
import * as K from './contractKernel';

/** Default floor of the auth-failure backoff window (kernel `auth.backoffBaseMs`). */
export const DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS = K.DEFAULT_AUTH_BASE_MS;
/** Default ceiling of the auth-failure backoff window (kernel `auth.backoffCapMs`). */
export const DEFAULT_AUTH_FAILURE_BACKOFF_MAX_MS = K.DEFAULT_AUTH_CAP_MS;
/** Default minimum interval between "still rejected" reminder logs. */
export const DEFAULT_AUTH_FAILURE_REMINDER_MS = 300_000;

/** How the delay is drawn from the window's cap: `equal` → [cap/2, cap], `full` → [0, cap], `none` → cap. */
export type AuthBackoffJitter = 'equal' | 'full' | 'none';

export interface AuthBackoffConfig {
  minMs: number;
  maxMs: number;
  jitter: AuthBackoffJitter;
  reminderMs: number;
}

export interface AuthBackoffState {
  /** Consecutive rejected probes in the current episode; 0 = not rejected. */
  failures: number;
  /** When the current episode's last error/reminder log was emitted. */
  lastLogAt: number | null;
  /** The kernel auth machine state of the current episode; `null` = not rejected. */
  kernel: K.AuthState | null;
}

export type AuthBackoffEvent =
  { type: 'rejected'; now: number; status: number } | { type: 'success'; now: number };

export type AuthLogEdge = 'enter' | 'reminder' | 'recover' | null;

export interface AuthBackoffDecision {
  /** Range to draw the wait before the next probe from; `null` = no auth wait. */
  delay: { minMs: number; maxMs: number } | null;
  logEdge: AuthLogEdge;
  state: AuthBackoffState;
}

export const INITIAL_AUTH_BACKOFF_STATE: AuthBackoffState = {
  failures: 0,
  lastLogAt: null,
  kernel: null,
};

/** HTTP statuses classified as an authentication/authorization rejection. */
export function isAuthRejectionStatus(status: unknown): status is 401 | 403 {
  return status === 401 || status === 403;
}

/** Extract an HTTP status from an activation error, if it carries one. */
export function activationErrorStatus(e: unknown): number | undefined {
  const err = e as any;
  const s = err?.status ?? err?.response?.status ?? err?.statusCode;
  return typeof s === 'number' ? s : undefined;
}

function norm(n: number, fallback: number): number {
  return Number.isFinite(n) && n >= 0 ? Math.min(2_147_483_647, Math.floor(n)) : fallback;
}

/**
 * Pure decision step: maps the worker event onto the kernel auth machine and the
 * kernel's window onto a delay range (jitter is an opt-in on top of the kernel window).
 */
export function authBackoffStep(
  state: AuthBackoffState,
  event: AuthBackoffEvent,
  cfg: AuthBackoffConfig
): AuthBackoffDecision {
  if (event.type === 'success') {
    if (!state.kernel?.isRejected) return { delay: null, logEdge: null, state };
    const r = K.authStep(state.kernel, 'requestOk', event.now);
    return {
      delay: null,
      logEdge: r.output.logRecovered ? 'recover' : null,
      state: INITIAL_AUTH_BACKOFF_STATE,
    };
  }
  // A floor below 1 ms would make every window 0 and retry rejected activations in a
  // tight loop; fall back to the default floor instead.
  const rawMin = norm(cfg.minMs, DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS);
  const min = rawMin >= 1 ? rawMin : DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS;
  const max = Math.max(min, norm(cfg.maxMs, DEFAULT_AUTH_FAILURE_BACKOFF_MAX_MS));
  const reminderMs = norm(cfg.reminderMs, 0);
  // `makeAuthBackoff` clamps to the kernel's MAX_POSITIVE_MS (10 min), but the worker
  // accepts up to 2^31-1 ms. The machine's step function has no such limit, so seed it
  // with the worker's validated values (defaults and trace limits are unchanged).
  let kernel = state.kernel ?? {
    ...K.makeAuthBackoff({ baseMs: min, capMs: max, reminderMs }),
    baseMs: min,
    capMs: max,
    reminderMs,
  };
  // While rejected, the kernel's tick decides whether a reminder log is due.
  // An injected wall clock can move backward; the kernel would read that as a wrap of
  // its modular clock and fire the reminder at once. Clamp the tick so a rollback
  // never counts as elapsed time (the rejection still uses the real timestamp).
  const tickNow = kernel.isRejected && event.now < kernel.lastLogMs ? kernel.lastLogMs : event.now;
  const tick = K.authStep(kernel, 'tick', tickNow);
  kernel = tick.state;
  const r = K.authStep(kernel, 'rejected', event.now);
  kernel = r.state;
  const cap = r.output.waitMs;
  const delay =
    cfg.jitter === 'equal'
      ? { minMs: Math.floor(cap / 2), maxMs: cap }
      : cfg.jitter === 'full'
        ? { minMs: 0, maxMs: cap }
        : { minMs: cap, maxMs: cap };
  // The kernel treats a zero reminder interval as disabled; the worker contract is
  // "remind on every subsequent rejected probe", so the adapter keeps that edge.
  // This edge is worker-only, so it is recorded in the adapter's `lastLogAt`, never in
  // kernel state. Guard it against a clock rollback: only remind once the clock has
  // reached the last logged timestamp.
  const zeroReminder =
    reminderMs === 0 &&
    !r.output.logRejected &&
    state.kernel?.isRejected === true &&
    event.now >= (state.lastLogAt ?? kernel.lastLogMs);
  const logEdge: AuthLogEdge = r.output.logRejected
    ? 'enter'
    : tick.output.logReminder || zeroReminder
      ? 'reminder'
      : null;
  return {
    delay,
    logEdge,
    // The kernel streak saturates; keep the diagnostic attempt count exact.
    state: {
      failures: state.failures + 1,
      lastLogAt:
        r.output.logRejected || tick.output.logReminder
          ? kernel.lastLogMs
          : zeroReminder
            ? event.now
            : (state.lastLogAt ?? kernel.lastLogMs),
      kernel,
    },
  };
}

/** Interval at which gated workers re-check the shared state while a probe is in flight. */
const PROBE_RECHECK_MS = 1_000;

/**
 * Longest single auth-backoff sleep. Workers re-admit after at most this long, so a
 * recovery observed by any worker wakes the others within about a second. Re-admission
 * sends no request; the shared `nextProbeAt` deadline still decides when a probe goes out.
 */
export const AUTH_WAIT_RECHECK_MS = 1_000;

/** Cap an auth-backoff wait at {@link AUTH_WAIT_RECHECK_MS}. */
export function boundedAuthWait(waitMs: number): number {
  const w = Number.isFinite(waitMs) ? Math.max(0, waitMs) : AUTH_WAIT_RECHECK_MS;
  return Math.min(w, AUTH_WAIT_RECHECK_MS);
}

/**
 * Admission ticket for one activation. `epoch` identifies the rejected episode
 * (or healthy period) it was admitted in; `probeId` is set only for the probe
 * that owns the shared probe slot. Outcomes are reported with the ticket so the
 * gate can ignore stale outcomes from an earlier epoch and release the probe
 * slot only for its current owner.
 */
export interface AuthTicket {
  probe: boolean;
  epoch: number;
  probeId?: number;
}

export type AuthAdmission = ({ ok: true } & AuthTicket) | { ok: false; waitMs: number };

/**
 * Per-client holder of the shared auth state. Workers call {@link admit} before
 * each activation and report the outcome with {@link onRejected} / {@link onSuccess}
 * / {@link onOtherOutcome}, passing the admission ticket.
 */
export class AuthBackoffGate {
  state: AuthBackoffState = INITIAL_AUTH_BACKOFF_STATE;
  /** Next probe deadline; `-Infinity` = inactive (clocks may start before the epoch). */
  nextProbeAt = Number.NEGATIVE_INFINITY;
  /** Shared retry deadline after the owning probe failed transiently (not an auth window). */
  retryAt = Number.NEGATIVE_INFINITY;
  /** Length of the current auth window; a probe admission restarts it (kernel `probe`). */
  private windowMs = 0;
  /** Bumped on every recovery; outcomes admitted in an older epoch are stale. */
  epoch = 0;
  private probeOwner: number | null = null;
  private nextProbeId = 1;
  /** The single client-level policy, fixed by the first worker that registers. */
  policy: AuthBackoffConfig | null = null;

  /**
   * Register a worker's auth-backoff settings. The first registration fixes the
   * client-level policy; every later worker uses that same policy, so the backoff
   * never depends on which worker wins a probe. Returns the effective policy and
   * whether the worker's own settings conflicted with it (and were ignored).
   */
  adopt(cfg: AuthBackoffConfig): { policy: AuthBackoffConfig; conflict: boolean } {
    if (!this.policy) {
      this.policy = { ...cfg };
      return { policy: this.policy, conflict: false };
    }
    const p = this.policy;
    const conflict =
      p.minMs !== cfg.minMs ||
      p.maxMs !== cfg.maxMs ||
      p.jitter !== cfg.jitter ||
      p.reminderMs !== cfg.reminderMs;
    return { policy: p, conflict };
  }

  get rejected(): boolean {
    return this.state.failures > 0;
  }

  get probeInFlight(): boolean {
    return this.probeOwner !== null;
  }

  admit(now: number): AuthAdmission {
    if (!this.rejected) return { ok: true, probe: false, epoch: this.epoch };
    if (this.probeOwner !== null) return { ok: false, waitMs: PROBE_RECHECK_MS };
    // The separate transient-retry deadline (set when a probe failed transiently) is
    // not an auth window, so it is checked on its own before the kernel decides.
    if (now < this.retryAt) return { ok: false, waitMs: this.retryAt - now };
    const k = this.state.kernel;
    if (k) {
      // A clock rollback before the window start would read as a wrap of the kernel's
      // modular clock and admit at once; hold until the clock catches up instead.
      if (now < k.windowStartMs) {
        return { ok: false, waitMs: Math.max(1, k.windowStartMs - now) };
      }
      // The kernel `probe` event decides admission and the remaining wait. The window it
      // checks is the adapter's drawn window, which equals the kernel window unless the
      // opt-in jitter is set (the kernel has no sampled-interval input).
      const d = K.authStep({ ...k, windowMs: this.windowMs }, 'probe', now);
      if (!d.output.probeAllowed) return { ok: false, waitMs: Math.max(1, d.output.waitMs) };
      // An admitted probe restarts the window at admission (kernel `windowStartMs`).
      // Without jitter the kernel's returned state is stored unchanged; with jitter the
      // kernel's own (undrawn) window length is kept so its doubling is unchanged.
      // Why this state write sits in the adapter, not the kernel: the kernel `probe`
      // step is pure and returns the next state; storing it is the impure holder's job.
      // The only adapter-side edits are (a) restoring the undrawn window when the opt-in
      // jitter is set (the kernel has no sampled-interval input), and (b) `nextProbeAt`
      // / `retryAt`, which are worker scheduling deadlines, not auth-machine state. The
      // transient retry deadline is kept out of the kernel on purpose: a transient
      // outcome must neither reset nor extend the auth window (traces/auth.json).
      // Without jitter, every kernel field is exactly the kernel's own output.
      this.state = {
        ...this.state,
        kernel: this.windowMs === k.windowMs ? d.state : { ...d.state, windowMs: k.windowMs },
      };
      this.nextProbeAt = now + d.output.waitMs;
    } else {
      if (now < this.nextProbeAt) return { ok: false, waitMs: this.nextProbeAt - now };
      this.nextProbeAt = now + this.windowMs;
    }
    const probeId = this.nextProbeId++;
    this.probeOwner = probeId;
    return { ok: true, probe: true, epoch: this.epoch, probeId };
  }

  /** True when `t` is the probe currently holding the slot. */
  private owns(t: AuthTicket): boolean {
    return t.probe && t.probeId !== undefined && t.probeId === this.probeOwner;
  }

  private release(t: AuthTicket): boolean {
    if (!this.owns(t)) return false;
    this.probeOwner = null;
    return true;
  }

  /**
   * Record a 401/403. Only the episode's first rejection or the owning probe's
   * rejection advances the backoff; concurrent non-probe requests that were already
   * in flight when the episode started just join the current window. A rejection
   * admitted before the last recovery is stale and changes nothing.
   */
  onRejected(
    now: number,
    status: number,
    ticket: AuthTicket,
    cfg: AuthBackoffConfig,
    rng: () => number
  ): { waitMs: number; logEdge: AuthLogEdge; attempt: number } {
    const owner = this.release(ticket);
    if (ticket.epoch !== this.epoch) {
      return {
        waitMs: this.rejected ? Math.max(0, this.nextProbeAt - now, this.retryAt - now) : 0,
        logEdge: null,
        attempt: this.state.failures,
      };
    }
    if (this.rejected && !owner) {
      return {
        waitMs: Math.max(0, this.nextProbeAt - now, this.retryAt - now),
        logEdge: null,
        attempt: this.state.failures,
      };
    }
    const d = authBackoffStep(this.state, { type: 'rejected', now, status }, this.policy ?? cfg);
    this.state = d.state;
    const r = rng();
    const j = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
    const range = d.delay ?? { minMs: 0, maxMs: 0 };
    const waitMs = Math.round(range.minMs + j * (range.maxMs - range.minMs));
    this.nextProbeAt = now + waitMs;
    this.retryAt = Number.NEGATIVE_INFINITY;
    this.windowMs = waitMs;
    return { waitMs, logEdge: d.logEdge, attempt: this.state.failures };
  }

  /**
   * Record a successful activation. Recovery ends the episode, bumps the epoch
   * (so in-flight outcomes from before it are ignored) and invalidates any older
   * probe's ownership of the slot. A stale success changes nothing.
   */
  onSuccess(now: number, cfg: AuthBackoffConfig, ticket: AuthTicket): AuthLogEdge {
    this.release(ticket);
    if (ticket.epoch !== this.epoch) return null;
    const d = authBackoffStep(this.state, { type: 'success', now }, this.policy ?? cfg);
    this.state = d.state;
    if (d.logEdge === 'recover') {
      this.epoch += 1;
      this.probeOwner = null;
    }
    if (!this.rejected) {
      this.nextProbeAt = Number.NEGATIVE_INFINITY;
      this.retryAt = Number.NEGATIVE_INFINITY;
      this.windowMs = 0;
    }
    return d.logEdge;
  }

  /**
   * The activation ended with a non-auth outcome. `cancelled` frees the probe slot
   * only. A transient failure (`retryInMs` given) of the owning probe also sets a
   * shared retry deadline of at least `retryInMs`, so other workers do not probe
   * immediately and bypass the failed probe's backoff.
   */
  onOtherOutcome(ticket: AuthTicket, transient?: { now: number; retryInMs: number }): void {
    if (!this.release(ticket)) return;
    if (transient && this.rejected && ticket.epoch === this.epoch) {
      this.retryAt = Math.max(this.retryAt, transient.now + Math.max(0, transient.retryInMs));
    }
  }
}

const gates = new WeakMap<object, AuthBackoffGate>();

/** The auth gate shared by every job worker of `client`. */
export function authBackoffGateFor(client: object): AuthBackoffGate {
  let g = gates.get(client);
  if (!g) {
    g = new AuthBackoffGate();
    gates.set(client, g);
  }
  return g;
}

/** Worker config fields governing the auth-failure backoff (shared by both worker kinds). */
export interface AuthFailureBackoffWorkerConfig {
  /** Floor (ms) of the client-shared backoff after activation is rejected with 401/403. Default `2000`. */
  authFailureBackoffMinMs?: number;
  /** Ceiling (ms) of the client-shared auth-failure backoff. Default `60000` (1 minute). */
  authFailureBackoffMaxMs?: number;
  /** Jitter applied to the auth-failure backoff window. Default `'none'` (the kernel window as is). */
  authFailureBackoffJitter?: AuthBackoffJitter;
  /** Minimum interval (ms) between "credentials still rejected" reminder logs. Default `300000`. */
  authFailureReminderMs?: number;
}

export function resolveAuthBackoffConfig(cfg: AuthFailureBackoffWorkerConfig): AuthBackoffConfig {
  return {
    minMs: cfg.authFailureBackoffMinMs ?? DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS,
    maxMs: cfg.authFailureBackoffMaxMs ?? DEFAULT_AUTH_FAILURE_BACKOFF_MAX_MS,
    jitter: cfg.authFailureBackoffJitter ?? 'none',
    reminderMs: cfg.authFailureReminderMs ?? DEFAULT_AUTH_FAILURE_REMINDER_MS,
  };
}

interface GateLog {
  error(...a: any[]): void;
  info(...a: any[]): void;
  debug(...a: any[]): void;
}

/** Emit the client-level log line for an auth state edge (no secrets). */
export function logAuthEdge(
  log: GateLog,
  edge: AuthLogEdge,
  details: { status?: number; authStrategy?: unknown; attempt?: number; retryInMs?: number }
): void {
  const base = { endpoint: '/v2/jobs/activation', ...details };
  if (edge === 'enter') log.error('activation.auth.rejected', base);
  else if (edge === 'reminder') log.error('activation.auth.still-rejected', base);
  else if (edge === 'recover') log.info('activation.auth.recovered', base);
}

/**
 * Run an auth probe (credential refresh, then activation) as one cancelable unit.
 * `cancel()` rejects at once with a CancelSdkError (so the caller frees the shared
 * probe slot immediately), cancels the activation if it already started, and
 * prevents it from starting if the refresh is still pending.
 */
export function cancelableProbe<T>(
  refresh: () => unknown,
  activate: () => PromiseLike<T> & { cancel?: () => void }
): Promise<T> & { cancel: () => void } {
  let cancelled = false;
  let inner: (PromiseLike<T> & { cancel?: () => void }) | null = null;
  let rejectOuter: (e: unknown) => void = () => {};
  const outer = new Promise<T>((resolve, reject) => {
    rejectOuter = reject;
    Promise.resolve()
      .then(refresh)
      .catch(() => undefined)
      .then(() => {
        if (cancelled) return;
        inner = activate();
        inner.then(resolve, reject);
      })
      .catch(reject);
  }) as Promise<T> & { cancel: () => void };
  outer.cancel = () => {
    if (cancelled) return;
    cancelled = true;
    try {
      inner?.cancel?.();
    } catch {
      /* ignore */
    }
    const err = new Error('Cancelled');
    err.name = 'CancelSdkError';
    rejectOuter(err);
  };
  return outer;
}
