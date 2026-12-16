/**
 * Client-scoped backoff for job activation rejected with 401/403.
 *
 * A rejected credential is not fixed by polling sooner; only a new credential
 * fixes it. Every job worker on one client shares a single "credentials rejected"
 * state, so a process with N job types sends one probe per backoff window
 * instead of N, backs off to a much longer ceiling than the transient-error
 * backoff in `pollBackoff.ts`, and logs once per rejected episode.
 *
 * The decision itself is the pure {@link authBackoffStep} function
 * `(state, event, cfg) -> (delay range, logEdge, state')`, kept apart from the
 * worker loop and from `pollBackoff.ts` so it can later be replaced by the
 * contract kernel's `activate.auth-backoff` step. {@link AuthBackoffGate} is the
 * thin, impure per-client holder the workers consult.
 */

/** Default floor of the auth-failure backoff window. */
export const DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS = 5_000;
/** Default ceiling of the auth-failure backoff window (5 minutes). */
export const DEFAULT_AUTH_FAILURE_BACKOFF_MAX_MS = 300_000;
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

export const INITIAL_AUTH_BACKOFF_STATE: AuthBackoffState = { failures: 0, lastLogAt: null };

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

/** Pure decision step. */
export function authBackoffStep(
  state: AuthBackoffState,
  event: AuthBackoffEvent,
  cfg: AuthBackoffConfig
): AuthBackoffDecision {
  if (event.type === 'success') {
    if (state.failures === 0) return { delay: null, logEdge: null, state };
    return { delay: null, logEdge: 'recover', state: INITIAL_AUTH_BACKOFF_STATE };
  }
  const min = norm(cfg.minMs, DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS);
  const max = Math.max(min, norm(cfg.maxMs, DEFAULT_AUTH_FAILURE_BACKOFF_MAX_MS));
  const failures = state.failures + 1;
  const cap = Math.min(max, min * 2 ** Math.min(failures - 1, 53));
  const delay =
    cfg.jitter === 'none'
      ? { minMs: cap, maxMs: cap }
      : cfg.jitter === 'full'
        ? { minMs: 0, maxMs: cap }
        : { minMs: Math.floor(cap / 2), maxMs: cap };
  let logEdge: AuthLogEdge = null;
  let lastLogAt = state.lastLogAt;
  if (state.failures === 0) {
    logEdge = 'enter';
    lastLogAt = event.now;
  } else if (lastLogAt === null || event.now - lastLogAt >= norm(cfg.reminderMs, 0)) {
    logEdge = 'reminder';
    lastLogAt = event.now;
  }
  return { delay, logEdge, state: { failures, lastLogAt } };
}

/** Interval at which gated workers re-check the shared state while a probe is in flight. */
const PROBE_RECHECK_MS = 1_000;

export type AuthAdmission = { ok: true; probe: boolean } | { ok: false; waitMs: number };

/**
 * Per-client holder of the shared auth state. Workers call {@link admit} before
 * each activation and report the outcome with {@link onRejected} / {@link onSuccess}
 * / {@link onOtherOutcome}.
 */
export class AuthBackoffGate {
  state: AuthBackoffState = INITIAL_AUTH_BACKOFF_STATE;
  nextProbeAt = 0;
  probeInFlight = false;

  get rejected(): boolean {
    return this.state.failures > 0;
  }

  admit(now: number): AuthAdmission {
    if (!this.rejected) return { ok: true, probe: false };
    if (this.probeInFlight) return { ok: false, waitMs: PROBE_RECHECK_MS };
    if (now < this.nextProbeAt) return { ok: false, waitMs: this.nextProbeAt - now };
    this.probeInFlight = true;
    return { ok: true, probe: true };
  }

  /**
   * Record a 401/403. Only the episode's first rejection or a probe's rejection
   * advances the backoff; concurrent non-probe requests that were already in
   * flight when the episode started just join the current window.
   */
  onRejected(
    now: number,
    status: number,
    wasProbe: boolean,
    cfg: AuthBackoffConfig,
    rng: () => number
  ): { waitMs: number; logEdge: AuthLogEdge; attempt: number } {
    if (wasProbe) this.probeInFlight = false;
    if (this.rejected && !wasProbe) {
      return {
        waitMs: Math.max(0, this.nextProbeAt - now),
        logEdge: null,
        attempt: this.state.failures,
      };
    }
    const d = authBackoffStep(this.state, { type: 'rejected', now, status }, cfg);
    this.state = d.state;
    const r = rng();
    const j = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
    const range = d.delay ?? { minMs: 0, maxMs: 0 };
    const waitMs = Math.round(range.minMs + j * (range.maxMs - range.minMs));
    this.nextProbeAt = now + waitMs;
    return { waitMs, logEdge: d.logEdge, attempt: this.state.failures };
  }

  onSuccess(now: number, cfg: AuthBackoffConfig, wasProbe: boolean): AuthLogEdge {
    if (wasProbe) this.probeInFlight = false;
    const d = authBackoffStep(this.state, { type: 'success', now }, cfg);
    this.state = d.state;
    if (!this.rejected) this.nextProbeAt = 0;
    return d.logEdge;
  }

  /** A probe ended with a non-auth outcome (transient error, cancel): free the probe slot. */
  onOtherOutcome(wasProbe: boolean): void {
    if (wasProbe) this.probeInFlight = false;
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
  /** Floor (ms) of the client-shared backoff after activation is rejected with 401/403. Default `5000`. */
  authFailureBackoffMinMs?: number;
  /** Ceiling (ms) of the client-shared auth-failure backoff. Default `300000` (5 minutes). */
  authFailureBackoffMaxMs?: number;
  /** Jitter applied to the auth-failure backoff window. Default `'equal'`. */
  authFailureBackoffJitter?: AuthBackoffJitter;
  /** Minimum interval (ms) between "credentials still rejected" reminder logs. Default `300000`. */
  authFailureReminderMs?: number;
}

export function resolveAuthBackoffConfig(cfg: AuthFailureBackoffWorkerConfig): AuthBackoffConfig {
  return {
    minMs: cfg.authFailureBackoffMinMs ?? DEFAULT_AUTH_FAILURE_BACKOFF_MIN_MS,
    maxMs: cfg.authFailureBackoffMaxMs ?? DEFAULT_AUTH_FAILURE_BACKOFF_MAX_MS,
    jitter: cfg.authFailureBackoffJitter ?? 'equal',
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
