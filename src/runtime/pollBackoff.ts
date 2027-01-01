/**
 * Activation pacing for job workers: the adapter over the contract kernel's poll machine
 * (`pollStep`). The kernel decides every wait window; this module draws the jitter within it.
 *
 * Job workers long-poll the broker for work. When an activation request fails at
 * the transport level (connection refused, connect timeout, DNS/LAN blip, a
 * broker restart, …) the worker must retry — but retrying on a flat, sub-millisecond
 * interval turns a transient outage into a tight error loop that floods logs and
 * hammers the (already unreachable) endpoint. Instead, each *consecutive* failure
 * backs off exponentially up to a cap, with jitter so a fleet of workers that all
 * lost connectivity at the same instant does not reconnect in lockstep (a
 * thundering herd). The backoff resets to zero the moment a poll succeeds.
 */

import {
  classifyActivateError,
  DEFAULT_POLL_ERROR_BASE_MS,
  DEFAULT_POLL_ERROR_CAP_MS,
  makePoll,
  type PollEvent,
  type PollState,
  pollStep,
} from './contractKernel';
import { liveRandom } from './random';

/** Default floor of the backoff window (first retry ≈ 1–2s). Ada `activate.error-backoff`. */
export const DEFAULT_POLL_BACKOFF_MIN_MS = DEFAULT_POLL_ERROR_BASE_MS;
/** Default ceiling of the backoff window. Ada `activate.error-backoff`. */
export const DEFAULT_POLL_BACKOFF_MAX_MS = DEFAULT_POLL_ERROR_CAP_MS;

/** `setTimeout` runs a longer delay after 1 ms, which would turn it into a tight poll loop. */
const MAX_TIMER_MS = 2_147_483_647;

export interface PollPacerConfig {
  /** Wait after an empty poll, and the lower limit of every error wait. */
  pollIntervalMs: number;
  /** First error backoff. `<= 0` disables the backoff: errors wait `pollIntervalMs`. */
  pollBackoffMinMs: number;
  /** Error backoff ceiling (the kernel caps it at ten minutes). */
  pollBackoffMaxMs: number;
}

/** One worker's poll machine. Each method feeds one event and returns the wait in ms. */
export class PollPacer {
  private _state: PollState;
  private readonly _intervalMs: number;

  constructor(
    cfg: PollPacerConfig,
    private readonly _rng: () => number = () => liveRandom.next()
  ) {
    const interval = Number.isFinite(cfg.pollIntervalMs) ? Math.round(cfg.pollIntervalMs) : 0;
    this._intervalMs = Math.min(MAX_TIMER_MS, Math.max(0, interval));
    // Disabled backoff is the shortest window the kernel models, so the poll interval (the
    // floor of every error wait) decides.
    const enabled = cfg.pollBackoffMinMs > 0;
    this._state = makePoll({
      pollIntervalMs: this._intervalMs,
      errorBaseMs: enabled ? cfg.pollBackoffMinMs : 1,
      errorCapMs: enabled ? cfg.pollBackoffMaxMs : 1,
    });
  }

  /** Consecutive transient activation errors. */
  get streak(): number {
    return this._state.streak;
  }

  /** An activation succeeded. Jobs: poll again at once. Empty: wait the poll interval. */
  onActivated(nJobs: number): number {
    return this._feed({ type: 'activateOk', nJobs });
  }

  /**
   * An activation failed. A 401/403 holds for the poll interval and leaves the error streak
   * alone (the client's shared auth window paces it); anything else backs off.
   */
  onError(status?: number): number {
    return this._feed({ type: 'activateError', class: classifyActivateError(status ?? 0) });
  }

  private _feed(event: PollEvent): number {
    const { state, output } = pollStep(this._state, event);
    this._state = state;
    const width = output.maxMs - output.minMs;
    const r = width > 0 ? this._rng() : 0;
    const draw = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
    const wait = output.minMs + Math.round(draw * width);
    // An interval beyond the kernel's range is still honoured, never silently shortened.
    return output.pacing === 'immediate' ? wait : Math.max(wait, this._intervalMs);
  }
}
