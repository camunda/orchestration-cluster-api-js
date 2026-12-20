/**
 * Capped exponential backoff with equal jitter for job-worker activation retries.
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
  DEFAULT_POLL_BACKPRESSURE_BASE_MS,
  DEFAULT_POLL_ERROR_BASE_MS,
  DEFAULT_POLL_ERROR_CAP_MS,
  backpressureHoldMs as kernelBackpressureHoldMs,
} from './contractKernel';
import { liveRandom } from './random';

/** Default floor of the backoff window (first retry ≈ 1–2s). Ada `activate.error-backoff`. */
export const DEFAULT_POLL_BACKOFF_MIN_MS = DEFAULT_POLL_ERROR_BASE_MS;
/** Default ceiling of the backoff window. Ada `activate.error-backoff`. */
export const DEFAULT_POLL_BACKOFF_MAX_MS = DEFAULT_POLL_ERROR_CAP_MS;

/**
 * Largest delay a browser/Node `setTimeout` can hold without overflow: the
 * 32-bit signed millisecond ceiling (2^31 - 1 ≈ 24.8 days). A larger delay is
 * silently coerced to ~1ms by the runtime, so we clamp the backoff window to
 * this bound to keep the "delay never exceeds the cap" contract meaningful and
 * avoid reintroducing the tight retry loop this helper exists to prevent.
 */
const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

export interface PollBackoffOptions {
  /** Base delay in ms; the first retry's cap. */
  minMs: number;
  /** Maximum delay in ms; the backoff never exceeds this. */
  maxMs: number;
  /**
   * Injectable RNG for deterministic tests; defaults to the live random source (which
   * yields `[0, 1)`). Any returned value is clamped to `[0, 1]`, so an injected
   * `1` is accepted and maps to the inclusive upper bound of the jitter window.
   */
  rng?: () => number;
}

/**
 * Compute the delay (ms) before the next activation retry.
 *
 * Uses capped exponential growth with *equal jitter*: for a 1-based `attempt`,
 * the cap is `min(maxMs, minMs * 2^(attempt-1))` and the returned delay is a
 * uniformly random value in `[cap/2, cap]`. Equal jitter (rather than full
 * jitter from 0) guarantees a non-trivial floor so retries always slow down,
 * while still de-synchronising concurrent workers.
 *
 * @param attempt 1-based count of consecutive failures (1 = first failure).
 * @returns a non-negative integer delay in milliseconds.
 */
export function computePollBackoffMs(attempt: number, opts: PollBackoffOptions): number {
  const rng = opts.rng ?? (() => liveRandom.next());
  // Defensively normalise every input. This helper is fed user-provided config
  // (`pollBackoffMinMs`/`pollBackoffMaxMs`) and an injectable rng, any of which
  // could be NaN, negative, fractional, or absurdly large. Normalise min/max to
  // non-negative integers within the safe setTimeout range so the rounded delay
  // can never overshoot the caller's ceiling and a huge maxMs can never overflow
  // setTimeout into a ~1ms tight retry loop — the very thing this helper avoids.
  const min = Number.isFinite(opts.minMs)
    ? Math.min(MAX_SAFE_TIMEOUT_MS, Math.max(0, Math.floor(opts.minMs)))
    : 0;
  const max = Number.isFinite(opts.maxMs)
    ? Math.min(MAX_SAFE_TIMEOUT_MS, Math.max(min, Math.floor(opts.maxMs)))
    : min;
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  // 2^(safeAttempt-1) can overflow to Infinity for absurd attempt counts; the
  // Math.min against `max` still yields a finite cap, so no explicit guard is
  // needed — but clamp the exponent anyway to avoid pointless huge intermediates.
  const exponent = Math.min(safeAttempt - 1, 53);
  const cap = Math.min(max, min * 2 ** exponent);
  const half = cap / 2;
  // An injected rng may return NaN or a value outside [0, 1]; clamp it to
  // [0, 1] so the jitter can never push the delay negative or to NaN.
  const r = rng();
  const jitter = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
  return Math.round(half + jitter * half);
}

/** Subset of worker config that governs activation-retry scheduling. */
export interface ActivationRetryDelayConfig {
  /** Normal poll cadence; also the fallback delay when backoff is disabled. */
  pollIntervalMs: number;
  /** Backoff floor. `<= 0` disables backoff (fall back to `pollIntervalMs`). */
  pollBackoffMinMs: number;
  /** Backoff ceiling. */
  pollBackoffMaxMs: number;
}

/**
 * Decide the delay (ms) before the next activation retry given a `attempt`-long
 * streak of consecutive failures.
 *
 * This is the single source of truth shared by {@link JobWorker} and
 * {@link ThreadedJobWorker} so their retry-scheduling behaviour cannot drift.
 * When backoff is disabled (`pollBackoffMinMs <= 0`) it falls back to the normal
 * poll interval rather than 0 — a 0ms reschedule would spin an even tighter
 * retry loop than the old behaviour, the opposite of what "disable" should mean.
 *
 * @param attempt 1-based count of consecutive failures (1 = first failure).
 * @param cfg worker retry-scheduling config.
 * @param rng optional injectable RNG forwarded to {@link computePollBackoffMs}.
 * @returns a non-negative integer delay in milliseconds.
 */
export function nextActivationRetryDelayMs(
  attempt: number,
  cfg: ActivationRetryDelayConfig,
  rng?: () => number
): number {
  if (cfg.pollBackoffMinMs > 0) {
    return computePollBackoffMs(attempt, {
      minMs: cfg.pollBackoffMinMs,
      maxMs: cfg.pollBackoffMaxMs,
      rng,
    });
  }
  // Backoff disabled: fall back to the normal poll cadence. Defensively
  // normalise it to a non-negative integer — `pollIntervalMs` is user-provided
  // config that could be fractional/negative/NaN, any of which would violate
  // this helper's documented contract and (for NaN/negative) be coerced by
  // setTimeout to a 0ms delay, spinning the very tight retry loop we avoid.
  return Number.isFinite(cfg.pollIntervalMs) ? Math.max(0, Math.round(cfg.pollIntervalMs)) : 0;
}

/**
 * Whether a failed activation is broker backpressure (Ada `Classify_Activate_Error` →
 * `Backpressure`: 429, or 503 with problem title `RESOURCE_EXHAUSTED`) rather than a failed
 * poll. Backpressure holds the poll error streak and is paced by
 * {@link backpressureHoldMs} (Ada decision `activate.backpressure-pacing`).
 */
export function isActivationBackpressure(e: unknown): boolean {
  const err = e as any;
  const status = err?.status ?? err?.response?.status ?? err?.statusCode;
  if (typeof status !== 'number') return false;
  const title = err?.title ?? err?.response?.data?.title;
  return (
    classifyActivateError(status, typeof title === 'string' ? title : undefined) === 'backpressure'
  );
}

/** Largest delay `setTimeout` honours without overflowing to ~0 ms (2^31 - 1). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Worker backpressure hold: `max(pollIntervalMs, 100)` with no jitter (Ada
 * `activate.backpressure-pacing`). Unlike the kernel's `backpressureHoldMs`, which bounds the
 * interval at the kernel's 600,000 ms positive range, this keeps any larger interval the workers
 * accept, clamped only to the timer-safe maximum, so a hold never polls sooner than configured.
 */
export function backpressureHoldMs(pollIntervalMs: number): number {
  const interval = Number.isFinite(pollIntervalMs)
    ? Math.min(Math.max(0, Math.round(pollIntervalMs)), MAX_TIMER_MS)
    : 0;
  return Math.max(interval, kernelBackpressureHoldMs(0));
}

/** First backpressure backoff ceiling (Ada `Default_Backpressure_Base_Ms`, 500 ms). */
export const POLL_BACKPRESSURE_BASE_MS = DEFAULT_POLL_BACKPRESSURE_BASE_MS;

/**
 * Independent activation backpressure backoff (Ada decision `activate.backpressure-pacing`,
 * camunda/orchestration-cluster-api-ada#117). The ceiling `D` is `min(500, cap)` on the first
 * backpressure since the last successful activation, then `min(2 * D, cap)`, where `cap` is the
 * worker's error cap (`pollBackoffMaxMs`). The wait is drawn uniformly from
 * `[max(floor, D - floor(D/2)), max(floor, D)]` with `floor = max(pollIntervalMs, 100)`.
 * The caller keeps `D` across transient/auth errors and resets it to 0 on any successful poll.
 *
 * @param previousCeilingMs the current ceiling (0 when no backpressure since the last success).
 * @returns the new ceiling and the delay before the next activation.
 */
export function nextBackpressureDelay(
  previousCeilingMs: number,
  cfg: { pollIntervalMs: number; pollBackoffMaxMs: number },
  rng: () => number = () => liveRandom.next()
): { ceilingMs: number; delayMs: number } {
  const cap = Number.isFinite(cfg.pollBackoffMaxMs)
    ? Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(cfg.pollBackoffMaxMs)))
    : DEFAULT_POLL_BACKOFF_MAX_MS;
  const prev = Number.isFinite(previousCeilingMs)
    ? Math.min(cap, Math.max(0, Math.floor(previousCeilingMs)))
    : 0;
  const ceilingMs =
    prev === 0
      ? Math.min(POLL_BACKPRESSURE_BASE_MS, cap)
      : prev > Math.trunc(cap / 2)
        ? cap
        : 2 * prev;
  const floor = backpressureHoldMs(cfg.pollIntervalMs);
  const minMs = Math.max(ceilingMs - Math.trunc(ceilingMs / 2), floor);
  const maxMs = Math.max(ceilingMs, floor);
  const r = rng();
  const jitter = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
  return { ceilingMs, delayMs: Math.round(minMs + jitter * (maxMs - minMs)) };
}
