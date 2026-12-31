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
}

export class InitiationLimiter {
  private state: InitiationLimiterState;
  private waiters: Waiter[] = [];

  constructor(
    readonly config: InitiationLimiterConfig,
    private readonly clock: Pick<Clock, 'now'> = liveClock
  ) {
    this.state =
      config.maxInFlight > 0
        ? makeInitiationLimiter({
            cap: config.maxInFlight,
            overflow: config.overflow,
            maxWaitMs: config.maxWaitMs,
          })
        : makeInitiationLimiter();
  }

  /** The kernel state (read-only snapshot). */
  snapshot(): InitiationLimiterState {
    return this.state;
  }

  private ask(waitedMs: number): InitiationAdmission {
    const r = initiationAcquire(this.state, waitedMs);
    this.state = r.state;
    return r.admission;
  }

  /**
   * Admit one initiating call. Resolves `false` when the kernel rejects it: the cap is reached
   * (FAIL_FAST) or the wait expired (BLOCK). An admitted call must `release()` exactly once.
   */
  async acquire(): Promise<boolean> {
    const first = this.ask(0);
    if (first !== 'wait') return first === 'admitted';
    const start = this.clock.now();
    const liveStart = liveClock.now();
    // The wait is a liveness bound: it must expire even when the injected clock is pinned.
    const waited = () =>
      Math.max(1, Math.floor(Math.max(this.clock.now() - start, liveClock.now() - liveStart)));
    return new Promise<boolean>((resolve) => {
      const deadline = liveClock.deadline(this.state.maxWaitMs);
      const waiter: Waiter = {
        ask: () => this.ask(waited()),
        settle: (admitted) => {
          deadline.dispose();
          this.waiters = this.waiters.filter((w) => w !== waiter);
          resolve(admitted);
        },
      };
      this.waiters.push(waiter);
      deadline.signal.addEventListener('abort', () => {
        // Expired: the kernel rejects at `maxWaitMs`, even if a slot is free.
        waiter.settle(this.ask(Math.max(waited(), this.state.maxWaitMs)) === 'admitted');
      });
    });
  }

  /** An admitted call finished: free its slot and offer it to the waiters in order. */
  release(): void {
    this.state = initiationRelease(this.state);
    for (;;) {
      const next = this.waiters[0];
      if (!next) return;
      const admission = next.ask();
      if (admission === 'wait') return;
      next.settle(admission === 'admitted');
    }
  }
}
