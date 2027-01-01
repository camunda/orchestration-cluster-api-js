// Language adapter for the contract kernel's initiation limiter (`Initiation_Limiter_State` in
// camunda/orchestration-cluster-api-ada, decision row `initiate.limiter-wait`). The kernel
// decides every admission; this class keeps only the waiter queue, the clocks and the timers.

import { type Clock, liveClock } from './clock';
import {
  type InitiationAdmission,
  type InitiationLimiterState,
  type InitiationOverflow,
  initiationAcquire,
  initiationRelease,
  makeInitiationLimiter,
} from './contractKernel';

export interface InitiationLimiterConfig {
  /** 0 disables the limiter. */
  maxInFlight: number;
  overflow: InitiationOverflow;
  maxWaitMs: number;
}

interface Waiter {
  ask(): InitiationAdmission;
  settle(admitted: boolean): void;
  /** (Re)start the wait deadline from the current `maxWaitMs`. */
  arm(): void;
}

export class InitiationLimiter {
  private state: InitiationLimiterState = makeInitiationLimiter();
  /** Admitted and not yet released. The kernel does not count while disabled, so this does. */
  private admitted = 0;
  private waiters: Waiter[] = [];

  constructor(
    config: InitiationLimiterConfig,
    private readonly clock: Pick<Clock, 'now'> = liveClock
  ) {
    this.configure(config);
  }

  /**
   * Apply new limits in place. Calls in flight stay counted, and waiters are decided again
   * under the new limits, keeping the time they have already waited.
   */
  configure({ maxInFlight, overflow, maxWaitMs }: InitiationLimiterConfig): void {
    const limits =
      maxInFlight > 0
        ? makeInitiationLimiter({ cap: maxInFlight, overflow, maxWaitMs })
        : makeInitiationLimiter();
    this.state = { ...limits, inFlight: this.admitted };
    this.offer();
    for (const w of this.waiters) w.arm();
  }

  /** The kernel state (read-only snapshot). */
  snapshot(): InitiationLimiterState {
    return this.state;
  }

  private ask(waitedMs: number): InitiationAdmission {
    const r = initiationAcquire(this.state, waitedMs);
    this.state = r.state;
    if (r.admission === 'admitted') this.admitted++;
    return r.admission;
  }

  /**
   * Admit one initiating call. Resolves `false` when the kernel rejects it: the cap is reached
   * (FAIL_FAST) or the wait expired (BLOCK). An admitted call must `release()` exactly once.
   * Rejects with the signal's reason, holding no slot, when `signal` aborts before admission.
   */
  async acquire(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const first = this.ask(0);
    if (first !== 'wait') return first === 'admitted';
    const start = this.clock.now();
    const liveStart = liveClock.now();
    // The wait is a liveness bound: it must expire even when the injected clock is pinned.
    const elapsed = () => Math.max(this.clock.now() - start, liveClock.now() - liveStart);
    // Whole milliseconds really waited: a slot freed before the deadline still admits.
    const waited = () => Math.max(0, Math.floor(elapsed()));
    return new Promise<boolean>((resolve, reject) => {
      let deadline: ReturnType<Clock['deadline']> | undefined;
      const leave = () => {
        deadline?.dispose();
        signal?.removeEventListener('abort', onAbort);
        this.waiters = this.waiters.filter((w) => w !== waiter);
      };
      const onAbort = () => {
        leave();
        reject(signal?.reason);
      };
      const waiter: Waiter = {
        ask: () => this.ask(waited()),
        settle: (admitted) => {
          leave();
          resolve(admitted);
        },
        arm: () => {
          deadline?.dispose();
          deadline = liveClock.deadline(Math.max(0, this.state.maxWaitMs - elapsed()));
          deadline.signal.addEventListener('abort', () => {
            // Expired: the kernel rejects at `maxWaitMs`, even if a slot is free.
            waiter.settle(this.ask(Math.max(waited(), this.state.maxWaitMs)) === 'admitted');
          });
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      waiter.arm();
    });
  }

  /** An admitted call finished: free its slot and offer it to the waiters in order. */
  release(): void {
    if (this.admitted > 0) this.admitted--;
    this.state = initiationRelease(this.state);
    this.offer();
  }

  private offer(): void {
    for (;;) {
      const next = this.waiters[0];
      if (!next) return;
      const admission = next.ask();
      if (admission === 'wait') return;
      next.settle(admission === 'admitted');
    }
  }
}
