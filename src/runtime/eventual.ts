// Eventual consistency polling runtime.
// This file purposely avoids depending on generated core modules (legacy path ../gen/core/* removed)
// and instead provides a lightweight CancelablePromise wrapper locally so it can be used
// by codegen without circular deps.

import type { Result } from '../resultClient';
import { type Clock, liveClock } from './clock';
import { EventualConsistencyTimeoutError } from './errors';
import type { Logger } from './logger';
import { liveRandom, type RandomSource } from './random';

export interface CancelablePromise<T> extends Promise<T> {
  cancel(): void;
}

function toCancelable<T>(
  factory: (signal: AbortSignal) => undefined | Promise<T>
): CancelablePromise<T> {
  const ac = new AbortController();
  let rejectFn: (e: any) => void = () => {};
  const p = new Promise<T>((resolve, reject) => {
    rejectFn = reject;
    const r = factory(ac.signal);
    if (r && typeof (r as Promise<T>).then === 'function') {
      (r as Promise<T>).then(resolve, reject);
    }
  }) as CancelablePromise<T>;
  p.cancel = () => {
    ac.abort();
    rejectFn(new Error('Cancelled'));
  };
  return p;
}

/** Manages eventual consistency for a given operation */
export interface ConsistencyOptions<T> {
  /* How long are you willing to wait, in ms? Set to 0 to ignore eventual consistency */
  waitUpToMs: number;
  /* How often will we poll the endpoint? Default 500ms */
  pollIntervalMs?: number; // user provided (optional override)
  /* Optional predicate function to determine if the result is valid */
  predicate?: (result: T) => boolean | Promise<boolean>;
  onAttempt?: (info: {
    attempt: number;
    elapsedMs: number;
    remainingMs: number;
    status?: number;
    predicateResult?: boolean;
    nextDelayMs?: number;
  }) => void;
  onComplete?: (info: { attempts: number; elapsedMs: number }) => void;
  abortSignal?: AbortSignal;
  /** When true, log every 200 attempt result body (raw response) before predicate evaluation */
  trace?: boolean;
}

// Internal union shape (reserved for potential future use when refactoring invoke handling)
type PollInvokeResult<T> =
  | { kind: 'success'; value: T; status?: number }
  | { kind: 'error'; error: any; status?: number };

/**
 * Extras that the generated client passes alongside the user's ConsistencyOptions. They are
 * not part of `ConsistencyOptions` itself — callers supply consistency, the client supplies
 * these — but they are visible to anyone importing `eventualPoll` from this module directly.
 */
type EventualInternals = {
  logger?: Logger;
  clock?: Clock;
  random?: RandomSource;
  /**
   * Default poll interval (ms) from the calling client's resolved configuration
   * (`CAMUNDA_SDK_EVENTUAL_POLL_DEFAULT_MS`). Supplied by the client so polling never
   * reads or validates `process.env` itself. Falls back to 500ms when absent.
   */
  pollDefaultMs?: number;
};

// errorMode: 'throw' returns CancelablePromise<T> rejecting on errors; 'result' resolves with Result<T> never throwing.
// Overloads (Option A):
// - Default / throw mode -> CancelablePromise<T>
// - Result mode -> CancelablePromise<Result<T>>
export function eventualPoll<T>(
  operationId: string,
  isGet: boolean,
  invoke: () => CancelablePromise<T>,
  options: ConsistencyOptions<T> & EventualInternals & { errorMode?: 'throw' | undefined }
): CancelablePromise<T>;
export function eventualPoll<T>(
  operationId: string,
  isGet: boolean,
  invoke: () => CancelablePromise<T>,
  options: ConsistencyOptions<T> & EventualInternals & { errorMode: 'result' }
): CancelablePromise<Result<T>>;
export function eventualPoll<T>(
  operationId: string,
  isGet: boolean,
  invoke: () => CancelablePromise<T>,
  options: ConsistencyOptions<T> & EventualInternals & { errorMode?: 'throw' | 'result' }
): CancelablePromise<any> {
  const { waitUpToMs, predicate, onAttempt, onComplete, abortSignal, trace } = options;
  const clock = options.clock ?? liveClock;
  const random = options.random ?? liveRandom;
  const elog = options.logger?.scope('eventual');
  const pollDefaultMs = options.pollDefaultMs || 500;
  const userInterval = options.pollIntervalMs;
  const baseInterval = userInterval != null ? userInterval : pollDefaultMs;
  const pollInterval = Math.max(10, baseInterval);

  if (waitUpToMs === 0) {
    const base = invoke();
    if (options.errorMode === 'result') {
      return toCancelable<Result<T>>((signal) => {
        signal.addEventListener('abort', () => base.cancel?.());
        return base
          .then((v) => ({ ok: true, value: v }) as Result<T>)
          .catch((e) => ({ ok: false, error: e }) as Result<T>);
      });
    }
    return base;
  }

  return toCancelable<any>((outerSignal) => {
    let attempts = 0;
    const started = clock.now();
    let cancelled = false;
    const abortImmediateStatuses = new Set([400, 401, 403, 409, 422]);

    const externalAbort = () => {
      cancelled = true;
    };
    if (abortSignal) {
      if (abortSignal.aborted) externalAbort();
      else abortSignal.addEventListener('abort', externalAbort);
    }
    const cleanup = () => {
      if (abortSignal) abortSignal.removeEventListener('abort', externalAbort);
    };

    const loop = (resolve: (v: T) => void, reject: (e: any) => void) => {
      if (cancelled || outerSignal.aborted) return reject(new Error('Cancelled'));
      attempts++;
      let settled = false;
      const settleOk = (val: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (options.errorMode === 'result') (resolve as any)({ ok: true, value: val } as Result<T>);
        else resolve(val);
      };
      const settleErr = (err: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (options.errorMode === 'result')
          (resolve as any)({ ok: false, error: err } as Result<T>);
        else reject(err);
      };
      const req = invoke();
      req
        .then(async (res: any) => {
          if (cancelled || outerSignal.aborted) return settleErr(new Error('Cancelled'));
          if (trace) {
            try {
              // Use debug to avoid spamming higher log levels; serialize carefully.
              const preview =
                typeof res === 'object' ? JSON.stringify(res).slice(0, 1000) : String(res);
              elog?.debug?.(() => [`op=${operationId} attempt=${attempts} trace body=${preview}`]);
            } catch {
              /* ignore serialization issues */
            }
          }
          let ok = true;
          try {
            if (predicate) ok = await predicate(res);
            else if (!isGet && res && typeof res === 'object' && Array.isArray(res.items))
              ok = res.items.length > 0;
          } catch (e) {
            return settleErr(e);
          }
          const elapsed = clock.now() - started;
          const remaining = waitUpToMs - elapsed;
          if (ok) {
            onAttempt?.({
              attempt: attempts,
              elapsedMs: elapsed,
              remainingMs: Math.max(0, remaining),
              status: 200,
              predicateResult: ok,
              nextDelayMs: 0,
            });
            if (trace) {
              elog?.debug?.(() => [
                `op=${operationId} attempt=${attempts} status=200 predicate=true elapsed=${elapsed}ms totalAttempts=${attempts}`,
              ]);
            }
            onComplete?.({ attempts, elapsedMs: elapsed });
            return settleOk(res);
          }
          if (remaining <= 0) {
            return settleErr(
              new EventualConsistencyTimeoutError({
                attempts,
                elapsedMs: elapsed,
                lastStatus: 200,
                lastResponse: res,
                operationId,
              })
            );
          }
          const delay = Math.min(pollInterval, remaining);
          onAttempt?.({
            attempt: attempts,
            elapsedMs: elapsed,
            remainingMs: Math.max(0, remaining),
            status: 200,
            predicateResult: ok,
            nextDelayMs: delay,
          });
          elog?.debug?.(() => [
            `op=${operationId} attempt=${attempts} status=200 predicate=false nextDelay=${delay}ms remaining=${remaining}`,
          ]);
          void clock.sleep(delay, outerSignal).then(
            () => loop(resolve, reject),
            () => {}
          );
        })
        .catch((err: any) => {
          if (cancelled || outerSignal.aborted) return settleErr(new Error('Cancelled'));
          const status: number | undefined = err?.status;
          const elapsed = clock.now() - started;
          const remaining = waitUpToMs - elapsed;
          if (status === 404 && isGet && remaining > 0) {
            const delay = Math.min(pollInterval, remaining);
            onAttempt?.({
              attempt: attempts,
              elapsedMs: elapsed,
              remainingMs: Math.max(0, remaining),
              status,
              predicateResult: false,
              nextDelayMs: delay,
            });
            void clock.sleep(delay, outerSignal).then(
              () => loop(resolve, reject),
              () => {}
            );
            return;
          }
          if (status === 429 && remaining > 0) {
            let delay = pollInterval * 2;
            const ra =
              err?.headers?.['retry-after'] ||
              err?.headers?.['Retry-After'] ||
              err?.body?.retryAfter ||
              err?.body?.['Retry-After'];
            if (ra) {
              const parsed = parseInt(ra, 10);
              if (!Number.isNaN(parsed)) delay = parsed < 1000 ? parsed * 1000 : parsed;
            }
            delay = Math.min(delay, pollInterval * 5, 2000, remaining);
            const jitter = 0.9 + random.next() * 0.2;
            delay = Math.floor(delay * jitter);
            onAttempt?.({
              attempt: attempts,
              elapsedMs: elapsed,
              remainingMs: Math.max(0, remaining),
              status,
              predicateResult: false,
              nextDelayMs: delay,
            });
            void clock.sleep(delay, outerSignal).then(
              () => loop(resolve, reject),
              () => {}
            );
            return;
          }
          if (status && (abortImmediateStatuses.has(status) || status >= 500))
            return settleErr(err);
          if (remaining <= 0)
            return settleErr(
              new EventualConsistencyTimeoutError({
                attempts,
                elapsedMs: elapsed,
                lastStatus: status,
                lastResponse: err?.body,
                operationId,
              })
            );
          return settleErr(err);
        });
    };

    return new Promise<T>((resolve, reject) => loop(resolve, reject));
  });
}
