// Transport pool adapter (issue #1071): every REST call of a client is admitted through the
// contract kernel's transport pool machine (contractKernel.ts §11, Ada §16,
// camunda/orchestration-cluster-api-ada#108) before it reaches the HTTP library.
//
// The kernel decides admission (cap, FAIL_FAST / BLOCK with a deadline), connection sizing
// (undici's `connections` is the kernel's `connections`), reuse versus a new connection, lost
// connections and reconnects, and the queuedMs / serverMs split. This adapter only keeps the
// waiter queue, the timers and the clock, and mutates kernel state through its functions.
//
// Because admitted calls never exceed the wire capacity the dispatcher was sized for, no call
// waits in undici's own queue: a call over the cap waits here, visibly, or fails.

import { liveClock } from './clock';
import {
  type CallTiming,
  type InitiationOverflow,
  makeTransportPool,
  poolAcquire,
  poolConnectionClosed,
  poolRelease,
  splitTiming,
  type TransportPoolState,
} from './contractKernel';
import type { Logger } from './logger';
import { markPreSend } from './sendTracking';

type FetchLike = (input: RequestInfo, init?: RequestInit) => Promise<Response>;

/** Raised when a REST call is not admitted: the pool is full (FAIL_FAST) or the wait expired. */
export interface TransportPoolRejection extends Error {
  code: 'TRANSPORT_POOL_EXHAUSTED';
  nonRetryable: true;
}

export interface TransportPoolOptions {
  /** In-flight cap (CAMUNDA_SDK_HTTP_MAX_CONNECTIONS). */
  cap: number;
  overflow: InitiationOverflow;
  maxWaitMs: number;
  /** ms clock. Default: the live clock (maxWaitMs is a liveness bound). */
  now?: () => number;
  logger?: Logger;
}

interface Waiter {
  wake: () => void;
}

// Yield one macrotask so the HTTP library has marked the socket of a just-finished call idle
// before the next admitted call is dispatched. Without it, undici sees every socket still busy
// and opens a new connection although the kernel answered "reuse an open one".
// Captured at load so a test's fake timers cannot stall every REST call on this turn.
const platformSetImmediate: ((cb: () => void) => unknown) | undefined =
  typeof setImmediate === 'function' ? setImmediate : undefined;
const yieldToLibrary = (): Promise<void> =>
  new Promise((r) =>
    platformSetImmediate
      ? platformSetImmediate(r)
      : // biome-ignore lint/plugin: one event-loop turn for the HTTP library, not a cadence or wait
        setTimeout(r, 0)
  );

const timings = new WeakMap<object, CallTiming>();

/** queuedMs / serverMs of a response the transport pool admitted (undefined otherwise). */
export function callTimingOf(res: unknown): CallTiming | undefined {
  return res && typeof res === 'object' ? timings.get(res) : undefined;
}

export class TransportPool {
  private state: TransportPoolState;
  private waiters: Waiter[] = [];
  private readonly now: () => number;
  private readonly logger?: Logger;

  constructor(opts: TransportPoolOptions) {
    this.state = makeTransportPool({
      cap: opts.cap,
      streamsPerConnection: 1, // HTTP/1.1: undici's fetch dispatcher
      overflow: opts.overflow,
      maxWaitMs: opts.maxWaitMs,
    });
    this.now = opts.now ?? (() => liveClock.now());
    this.logger = opts.logger;
  }

  /** The kernel state (read-only snapshot). */
  snapshot(): TransportPoolState {
    return this.state;
  }

  /** Connections the HTTP library may open: the kernel's pool size. */
  get connections(): number {
    return this.state.connections;
  }

  /** An open connection closed (server, idle timeout, transport error). */
  connectionClosed(callsOnConnection = 0): void {
    this.state = poolConnectionClosed(this.state, callsOnConnection);
    // The next acquire reopens (and counts the reconnect); nothing to wake: no stream freed.
  }

  /**
   * Admit one call. Resolves with whether the kernel asked for a new connection; rejects
   * with a TransportPoolRejection (FAIL_FAST, or BLOCK past maxWaitMs) or the abort reason.
   */
  async acquire(signal?: AbortSignal | null): Promise<{ newConnection: boolean }> {
    const start = this.now();
    // FIFO: a newcomer never overtakes a call already waiting.
    if (this.waiters.length === 0) {
      const r = this.tryAcquire(0);
      if (r) return r;
    }
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const waited = Math.max(0, this.now() - start);
      const remaining = this.state.maxWaitMs - waited;
      if (this.state.overflow !== 'block' || remaining <= 0) {
        // Ask the kernel: it answers rejected (or admits, when a slot is free and the
        // deadline has not passed).
        const r = this.tryAcquire(Math.max(1, Math.ceil(waited)));
        if (r) return r;
      }
      await this.waitTurn(remaining, signal);
      let r: { newConnection: boolean } | undefined;
      try {
        r = this.tryAcquire(Math.floor(Math.max(0, this.now() - start)));
      } catch (e) {
        // Rejected past the deadline: hand a freed slot on to the next waiter.
        this.wakeNext();
        throw e;
      }
      if (r) {
        this.wakeNext();
        return r;
      }
    }
  }

  /** A call is done. `onClosedConnection`: its connection failed while it was in flight. */
  release(onClosedConnection = false): void {
    this.state = poolRelease(this.state, onClosedConnection);
    this.wakeNext();
  }

  /** Wraps a fetch so every call is admitted here and released when its response arrives. */
  wrapFetch(f: FetchLike, opts: { yieldBeforeReuse?: boolean } = {}): FetchLike {
    const yieldBeforeReuse = opts.yieldBeforeReuse !== false;
    return async (input, init) => {
      const signal =
        init?.signal ??
        (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
      let newConnection: boolean;
      try {
        ({ newConnection } = await this.acquire(signal));
      } catch (e) {
        markPreSend(e);
        throw e;
      }
      const admittedAt = this.now();
      let released = false;
      const release = (closed: boolean) => {
        if (released) return;
        released = true;
        this.release(closed);
      };
      try {
        if (yieldBeforeReuse && !newConnection) await yieldToLibrary();
        const sentAt = this.now();
        const res = await f(input, init);
        const timing = splitTiming(admittedAt, sentAt, this.now());
        try {
          if (res && typeof res === 'object') timings.set(res, timing);
        } catch {
          /* ignore */
        }
        this.logger?.trace?.(
          `transport: queuedMs=${Math.round(timing.queuedMs)} serverMs=${Math.round(timing.serverMs)}`
        );
        release(false);
        return res;
      } catch (e) {
        // A transport error (not a caller abort) may have lost the call's connection.
        const aborted = !!signal?.aborted || (e as any)?.name === 'AbortError';
        release(!aborted);
        throw e;
      } finally {
        release(false);
      }
    };
  }

  private tryAcquire(waitedMs: number): { newConnection: boolean } | undefined {
    const r = poolAcquire(this.state, waitedMs);
    this.state = r.state;
    if (r.admission === 'admitted') return { newConnection: r.newConnection };
    if (r.admission === 'rejected') throw this.rejection();
    return undefined;
  }

  private rejection(): TransportPoolRejection {
    const s = this.state;
    const err = new Error(
      s.overflow === 'block' && s.maxWaitMs > 0
        ? `REST call not admitted: ${s.cap} calls in flight (CAMUNDA_SDK_HTTP_MAX_CONNECTIONS) for ${s.maxWaitMs} ms (CAMUNDA_SDK_HTTP_POOL_MAX_WAIT_MS)`
        : `REST call not admitted: ${s.cap} calls in flight (CAMUNDA_SDK_HTTP_MAX_CONNECTIONS, CAMUNDA_SDK_HTTP_POOL_OVERFLOW=FAIL_FAST)`
    ) as TransportPoolRejection;
    err.name = 'TransportPoolExhaustedError';
    err.code = 'TRANSPORT_POOL_EXHAUSTED';
    err.nonRetryable = true;
    return err;
  }

  private waitTurn(timeoutMs: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      // maxWaitMs is a liveness bound: it must expire even under a pinned clock.
      const deadline = liveClock.deadline(Math.max(1, Math.ceil(timeoutMs)));
      const done = () => {
        deadline.dispose();
        deadline.signal.removeEventListener('abort', waiter.wake);
        signal?.removeEventListener?.('abort', onAbort);
        this.waiters = this.waiters.filter((w) => w !== waiter);
      };
      const waiter: Waiter = {
        wake: () => {
          done();
          resolve();
        },
      };
      const onAbort = () => {
        done();
        reject(signal?.reason ?? new Error('aborted'));
      };
      this.waiters.push(waiter);
      deadline.signal.addEventListener('abort', waiter.wake, { once: true });
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  private wakeNext(): void {
    if (this.state.inFlight < this.state.cap) this.waiters[0]?.wake();
  }
}

/**
 * Hooks the dispatcher's connection events into the pool: a closed connection is a lost
 * connection to the kernel (the next one opened is a counted reconnect).
 */
export function observeDispatcher(pool: TransportPool, dispatcher: unknown): void {
  const d = dispatcher as { on?: (ev: string, fn: (...a: any[]) => void) => unknown };
  if (typeof d?.on !== 'function') return;
  try {
    d.on('disconnect', () => pool.connectionClosed(0));
  } catch {
    /* never throw */
  }
}
