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
import { deferSend, markUnsent, recheckSendGuard } from './sendTracking';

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
  /** `granted`: a freed slot was reserved for this waiter (see wakeNext). */
  wake: (granted: boolean) => void;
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

// Keyed on the wrapped body stream, not the Response: a retained reader, a clone (tee) or an
// in-progress read keeps the stream reachable, so the permit is held while the body is in use.
// An abandoned body cancels the underlying transport before its capacity is released.
const releaseOnCollect: FinalizationRegistry<() => void> | undefined =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((abandon) => abandon())
    : undefined;

const timings = new WeakMap<object, CallTiming>();

/**
 * Carry the call timing of `from` onto `to`: a layer that rebuilds the response (provider
 * redaction) must keep it visible to {@link callTimingOf}.
 * @internal
 */
export function copyCallTiming(from: unknown, to: unknown): void {
  const t = callTimingOf(from);
  if (t && to && typeof to === 'object') timings.set(to, t);
}

/** queuedMs / serverMs of a response the transport pool admitted (undefined otherwise). */
export function callTimingOf(res: unknown): CallTiming | undefined {
  return res && typeof res === 'object' ? timings.get(res) : undefined;
}

export class TransportPool {
  private state: TransportPoolState;
  private waiters: Waiter[] = [];
  // Slots freed and handed to a woken waiter that has not yet resumed to take them. A newcomer
  // arriving in the same turn must not overtake it (FIFO across the handoff).
  private reserved = 0;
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
    const r = this.acquireNow();
    if (r) return r;
    return this.acquireSlow(signal);
  }

  /**
   * Synchronous fast path: admits at once when no call is waiting and a slot is free
   * (FIFO: a newcomer never overtakes a waiter). Rejects (throws) under FAIL_FAST when full.
   * Returns undefined when the call has to wait.
   */
  private acquireNow(): { newConnection: boolean } | undefined {
    if (this.waiters.length !== 0 || this.reserved !== 0) return undefined;
    return this.tryAcquire(0);
  }

  private async acquireSlow(signal?: AbortSignal | null): Promise<{ newConnection: boolean }> {
    const start = this.now();
    const liveStart = liveClock.now();
    // Elapsed wait: the injected clock, but never less than live time (maxWaitMs is a
    // liveness bound and must hold even when the injected clock is pinned).
    const elapsed = () => Math.max(0, this.now() - start, liveClock.now() - liveStart);
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const waited = elapsed();
      const remaining = this.state.maxWaitMs - waited;
      if (this.state.overflow !== 'block' || remaining <= 0) {
        // Ask the kernel: it answers rejected (or admits, when a slot is free and the
        // deadline has not passed).
        const r = this.tryAcquire(Math.max(1, Math.ceil(waited)));
        if (r) return r;
      }
      const granted = await this.waitTurn(remaining, signal);
      // The reservation ends here: the slot is taken (or handed on) below, in this same turn.
      if (granted) this.reserved--;
      let r: { newConnection: boolean } | undefined;
      try {
        r = this.tryAcquire(Math.floor(elapsed()));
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

  /**
   * Wraps a fetch so every call is admitted here. The permit is held until the response body
   * has been read to its end, cancelled or failed (the socket is busy until then), or until the
   * call fails; a response without a body releases it when the headers arrive.
   */
  wrapFetch(f: FetchLike, opts: { yieldBeforeReuse?: boolean } = {}): FetchLike {
    const yieldBeforeReuse = opts.yieldBeforeReuse !== false;
    return async (input, init) => {
      const signal =
        init?.signal ??
        (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
      // Not sent while it waits for admission: a cancel or rejection here is provably unsent.
      const resumeSend = deferSend(input);
      let newConnection: boolean;
      // Admitted synchronously when a slot is free: the call reaches fetch in the same turn,
      // exactly as without the pool (fetch itself honours an already-aborted signal).
      let waited = false;
      try {
        const now = this.acquireNow();
        if (now) ({ newConnection } = now);
        else {
          waited = true;
          ({ newConnection } = await this.acquireSlow(signal));
        }
      } catch (e) {
        const err = perAttemptAbort(e, signal);
        markUnsent(err);
        throw err;
      }
      const admittedAt = this.now();
      let released = false;
      const release = (closed: boolean) => {
        if (released) return;
        released = true;
        this.release(closed);
      };
      try {
        if (yieldBeforeReuse && !newConnection) {
          await yieldToLibrary();
          waited = true;
        }
        // The dispatch boundary: a job-command retry whose lease expired while queued is
        // stopped here, not sent against a newer activation.
        // A cancel that landed after the waiter woke (or during the reuse yield) is also
        // stopped here: a fetch that ignores its signal must not send a cancelled call.
        try {
          if (waited) {
            if (signal?.aborted) throw signal.reason ?? new Error('aborted');
            recheckSendGuard(input);
          }
        } catch (e) {
          const err = perAttemptAbort(e, signal);
          markUnsent(err);
          release(false);
          throw err;
        }
        resumeSend();
        const sentAt = this.now();
        const res = await f(input, init);
        const timing = splitTiming(admittedAt, sentAt, this.now());
        this.logger?.trace?.(
          `transport: queuedMs=${Math.round(timing.queuedMs)} serverMs=${Math.round(timing.serverMs)}`
        );
        const out = this.holdUntilBodyDone(res, release);
        try {
          if (out && typeof out === 'object') timings.set(out, timing);
        } catch {
          /* ignore */
        }
        return out;
      } catch (e) {
        // A transport error (not a caller abort) may have lost the call's connection.
        const aborted = !!signal?.aborted || (e as any)?.name === 'AbortError';
        release(!aborted);
        throw e;
      }
    };
  }

  /**
   * Returns a response whose body releases the permit when it ends, errors or is cancelled.
   * The body is streamed through unchanged (never buffered).
   */
  private holdUntilBodyDone(res: Response, release: (closed: boolean) => void): Response {
    const body = (res as any)?.body as ReadableStream<Uint8Array> | null | undefined;
    if (
      !body ||
      typeof (body as any).getReader !== 'function' ||
      typeof Response === 'undefined' ||
      // An empty body frees the socket with the headers; callers commonly never read it.
      res.headers?.get?.('content-length') === '0'
    ) {
      release(false);
      return res;
    }
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      reader = body.getReader();
    } catch {
      release(false);
      return res;
    }
    // The wrapper pulls only on demand, so watch the source independently: a body that
    // fails, aborts or has already ended before the caller reads it must still free the permit.
    // While the source is being cancelled its socket may still be busy: only the settled
    // cancellation releases the permit, never the closed/read paths racing it.
    let cancelling = false;
    // One cancellation per body: a later caller (e.g. the collect finalizer racing a pending
    // body.cancel()) must wait on the first, whose settlement is what frees the socket.
    let cancellation: Promise<void> | undefined;
    const cancelThenRelease = (reason?: unknown): Promise<void> => {
      if (cancellation) return cancellation;
      cancelling = true;
      let p: Promise<void>;
      try {
        p = Promise.resolve(reader.cancel(reason));
      } catch (e) {
        p = Promise.reject(e);
      }
      cancellation = p.then(
        () => release(false),
        (e) => {
          release(false);
          throw e;
        }
      );
      return cancellation;
    };
    reader.closed.then(
      () => {
        if (!cancelling) release(false);
      },
      (e) => {
        if (!cancelling) release((e as any)?.name !== 'AbortError');
      }
    );
    const wrapped = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              if (!cancelling) release(false);
              c.close();
            } else c.enqueue(value);
          } catch (e) {
            if (!cancelling) release((e as any)?.name !== 'AbortError');
            c.error(e);
          }
        },
        cancel(reason) {
          return cancelThenRelease(reason);
        },
      },
      // Pull only when the caller reads: never buffer ahead of the consumer.
      { highWaterMark: 0 }
    );
    let out: Response;
    try {
      out = new Response(wrapped, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch {
      // A status Response cannot be constructed with (e.g. 101): keep the original, release.
      reader.releaseLock();
      release(false);
      return res;
    }
    // Safety net: a caller that drops the response without reading or cancelling its body
    // must not hold the permit forever.
    releaseOnCollect?.register(wrapped, () => {
      cancelThenRelease().catch(() => {});
    });
    for (const k of ['url', 'redirected', 'type'] as const) {
      try {
        Object.defineProperty(out, k, { value: (res as any)[k], configurable: true });
      } catch {
        /* ignore */
      }
    }
    return out;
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

  private waitTurn(timeoutMs: number, signal?: AbortSignal | null): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      // maxWaitMs is a liveness bound: it must expire even under a pinned clock.
      const deadline = liveClock.deadline(Math.max(1, Math.ceil(timeoutMs)));
      const done = () => {
        deadline.dispose();
        deadline.signal.removeEventListener('abort', onDeadline);
        signal?.removeEventListener?.('abort', onAbort);
        this.waiters = this.waiters.filter((w) => w !== waiter);
      };
      const waiter: Waiter = {
        wake: (granted) => {
          done();
          resolve(granted);
        },
      };
      const onDeadline = () => waiter.wake(false);
      const onAbort = () => {
        done();
        reject(signal?.reason ?? new Error('aborted'));
      };
      this.waiters.push(waiter);
      deadline.signal.addEventListener('abort', onDeadline, { once: true });
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  private wakeNext(): void {
    const w = this.waiters[0];
    if (!w || this.state.inFlight + this.reserved >= this.state.cap) return;
    this.reserved++;
    w.wake(true);
  }
}

/**
 * Hooks the dispatcher's connection events into the pool: a closed connection or a failed
 * connect attempt is a lost connection to the kernel (the next one opened is a counted reconnect).
 */
export function observeDispatcher(pool: TransportPool, dispatcher: unknown): void {
  const d = dispatcher as { on?: (ev: string, fn: (...a: any[]) => void) => unknown };
  if (typeof d?.on !== 'function') return;
  try {
    d.on('disconnect', () => pool.connectionClosed(0));
    // A connect that fails (refused, TLS error) emits 'connectionError' and never
    // 'disconnect': take back the connection counted on admission, exactly once.
    d.on('connectionError', () => pool.connectionClosed(0));
  } catch {
    /* never throw */
  }
}

// Fetches whose every call is already admitted through a transport pool (and carries the
// client's dispatcher). A second admission on top would hold two permits for one call.
const admittedFetches = new WeakSet<object>();

/** Record that every call through `f` is already admitted (see withHttpDispatcher). */
export function markAdmittedFetch<F>(f: F): F {
  if (f && (typeof f === 'function' || typeof f === 'object')) admittedFetches.add(f as object);
  return f;
}

/** True when every call through `f` is already admitted by a transport pool. */
export function isAdmittedFetch(f: unknown): boolean {
  return !!f && (typeof f === 'function' || typeof f === 'object') && admittedFetches.has(f);
}

/**
 * A cancellation raised by the pool for one queued attempt. The caller's `signal.reason` may be
 * shared with requests already dispatched (one shutdown signal), so it must never be tagged as
 * unsent: a fresh per-attempt error carries the evidence, with the reason as its cause.
 */
function perAttemptAbort(e: unknown, signal: AbortSignal | null | undefined): unknown {
  if (!signal?.aborted || e !== signal.reason || e === undefined) return e;
  const name = (e as any)?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError';
  const err = new Error((e as any)?.message ?? 'The operation was aborted.', { cause: e });
  err.name = name;
  return err;
}
