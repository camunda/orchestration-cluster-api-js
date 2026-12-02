// Worker activation adapter over the contract kernel (src/runtime/contractKernel.ts).
//
// Two kernel machines size every activation request:
// - the worker slot machine (`SlotState`): activated, not yet settled jobs against
//   `maxParallelJobs`, and
// - the worker activation AIMD (`BackpressureState`): how many jobs one activation may ask
//   for while the broker signals backpressure.
//
// Only `activate` is admitted against the AIMD limit; completing, failing or throwing a job
// never is, and never takes an HTTP permit-gate slot here either: the slot counter is not
// the HTTP gate's counter. The worker mutates this state only through the kernel.
//
// Workers run the AIMD observe-only in every profile for now (see workerActivationObserveOnly),
// so backpressure never lowers the activation request size. With `observeOnly: false` the
// adapter uses the tuned contract AIMD (shed ~10% per signal, floor `max(1, maxParallelJobs / 4)`, recover a
// quarter of capacity every 16 healthy activations), so a routine 429/503 on Camunda 8 does
// not pin the request size at 1
// (https://github.com/camunda/orchestration-cluster-api-csharp/pull/614).

import {
  activationFloor,
  admitsRpc,
  type BackpressureState,
  isBackpressureStatus,
  MAX_SLOTS,
  makeBackpressure,
  makeSlotState,
  onBackpressure,
  onHealthy,
  releaseSlots,
  requestedBatchSize,
  reserveSlots,
  type SlotState,
} from './contractKernel';

/** Healthy activations per AIMD recovery step (contract default). */
export const ACTIVATION_RECOVERY_WINDOW = 16;

export interface WorkerActivationOptions {
  /** Worker capacity (`maxParallelJobs`). */
  capacity: number;
  /** Observe-only: backpressure is observed but never lowers the activation size. */
  observeOnly: boolean;
}

/**
 * Whether a worker's activation AIMD is observe-only. Interim policy, mirroring
 * https://github.com/camunda/orchestration-cluster-api-csharp/pull/614: in EVERY profile
 * (including the default BALANCED) backpressure is observed but never lowers
 * `maxJobsToActivate`, so worker throughput matches 10.4.x. The HTTP permit gate still
 * applies the profile. The tuned active path (`observeOnly: false`) stays available to the
 * adapter and is unit-tested, pending the Camunda 8 performance A/B.
 */
export function workerActivationObserveOnly(_client: unknown): boolean {
  return true;
}

function statusOf(err: any): number | undefined {
  const s = err?.status ?? err?.response?.status;
  return typeof s === 'number' ? s : undefined;
}

export class WorkerActivation {
  private _slots: SlotState;
  private _aimd: BackpressureState;
  /** Configured capacity; may exceed the kernel's MAX_SLOTS bound. */
  private _capacity: number;
  /** In-flight count when the capacity exceeds MAX_SLOTS (the kernel slot machine cannot model it). */
  private _bigInFlight = 0;
  private _observeOnly: boolean;

  constructor(opts: WorkerActivationOptions) {
    // Preserve the SDK's configured capacity: above the kernel's MAX_SLOTS bound the adapter
    // keeps the slot count itself with the kernel's exact semantics (never silently narrowed).
    const capacity = Math.max(1, Math.trunc(opts.capacity) || 1);
    this._capacity = capacity;
    this._observeOnly = opts.observeOnly;
    const kCap = Math.min(MAX_SLOTS, capacity);
    this._slots = makeSlotState(kCap);
    this._aimd = makeBackpressure({
      minLimit: activationFloor(kCap),
      maxLimit: kCap,
      recoveryWindow: ACTIVATION_RECOVERY_WINDOW,
      observeOnly: opts.observeOnly,
    });
  }

  /** Activated jobs not yet settled (the kernel's `inFlight`). */
  get inFlight(): number {
    return this._big ? this._bigInFlight : this._slots.inFlight;
  }

  get capacity(): number {
    return this._capacity;
  }

  private get _big(): boolean {
    return this._capacity > MAX_SLOTS;
  }

  /** The AIMD activation limit (equals capacity when observe-only). */
  get activationLimit(): number {
    return this._big && this._observeOnly ? this._capacity : this._aimd.currentLimit;
  }

  /** Kernel snapshots, for diagnostics and tests. */
  snapshot(): { slots: SlotState; aimd: BackpressureState } {
    return { slots: this._slots, aimd: this._aimd };
  }

  /**
   * How many jobs the next activation may request: 0 means do not poll now (full, stopped,
   * or not admitted). `outstanding` is the number of activation requests already in flight.
   */
  nextBatchSize(outstanding = 0): number {
    if (!admitsRpc(this._aimd, 'activate', outstanding)) return 0;
    if (this._big) {
      if (this._slots.stopped) return 0;
      return Math.max(0, Math.min(this._capacity - this._bigInFlight, this.activationLimit));
    }
    return requestedBatchSize(this._slots, this._aimd.currentLimit);
  }

  /** Take slots for activated jobs. Returns how many were taken. */
  reserve(count: number): number {
    if (this._big) {
      if (this._slots.stopped) return 0;
      const taken = Math.max(
        0,
        Math.min(Math.trunc(count) || 0, this._capacity - this._bigInFlight)
      );
      this._bigInFlight += taken;
      return taken;
    }
    const r = reserveSlots(this._slots, count);
    this._slots = r.state;
    return r.taken;
  }

  /** Free slots for settled (or abandoned) jobs. True when the poller should wake now. */
  release(count = 1): boolean {
    if (this._big) {
      const c = Math.max(0, Math.trunc(count) || 0);
      const wasFull = this._bigInFlight === this._capacity;
      this._bigInFlight = Math.max(0, this._bigInFlight - c);
      return !this._slots.stopped && wasFull && this._bigInFlight < this._capacity;
    }
    const r = releaseSlots(this._slots, count);
    this._slots = r.state;
    return r.wakePoller;
  }

  /** An activation round trip succeeded (jobs or an empty long poll). */
  onActivationSuccess(): void {
    this._aimd = onHealthy(this._aimd);
  }

  /** An activation failed. Only a 429/503 backpressure signal feeds the AIMD. */
  onActivationError(err: unknown): void {
    const status = statusOf(err);
    if (status !== undefined && isBackpressureStatus(status)) {
      this._aimd = onBackpressure(this._aimd);
    }
  }
}
