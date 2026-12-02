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
// LEGACY profile (`CAMUNDA_SDK_BACKPRESSURE_PROFILE=LEGACY`): the AIMD is observe-only, so
// backpressure never lowers the activation request size. Other profiles use the tuned
// contract AIMD (shed ~10% per signal, floor `max(1, maxParallelJobs / 4)`, recover a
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
  /** LEGACY profile: backpressure is observed but never lowers the activation size. */
  observeOnly: boolean;
}

/** Read the LEGACY (observe-only) flag from a client, tolerating minimal test doubles. */
export function clientBackpressureObserveOnly(client: unknown): boolean {
  try {
    const getConfig = (client as { getConfig?: () => any })?.getConfig;
    if (typeof getConfig !== 'function') return false;
    return getConfig.call(client)?.backpressure?.observeOnly === true;
  } catch {
    return false;
  }
}

function statusOf(err: any): number | undefined {
  const s = err?.status ?? err?.response?.status;
  return typeof s === 'number' ? s : undefined;
}

export class WorkerActivation {
  private _slots: SlotState;
  private _aimd: BackpressureState;

  constructor(opts: WorkerActivationOptions) {
    const capacity = Math.max(1, Math.min(MAX_SLOTS, Math.trunc(opts.capacity) || 1));
    this._slots = makeSlotState(capacity);
    this._aimd = makeBackpressure({
      minLimit: activationFloor(capacity),
      maxLimit: capacity,
      recoveryWindow: ACTIVATION_RECOVERY_WINDOW,
      observeOnly: opts.observeOnly,
    });
  }

  /** Activated jobs not yet settled (the kernel's `inFlight`). */
  get inFlight(): number {
    return this._slots.inFlight;
  }

  get capacity(): number {
    return this._slots.capacity;
  }

  /** The AIMD activation limit (equals capacity under LEGACY). */
  get activationLimit(): number {
    return this._aimd.currentLimit;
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
    return requestedBatchSize(this._slots, this._aimd.currentLimit);
  }

  /** Take slots for activated jobs. Returns how many were taken. */
  reserve(count: number): number {
    const r = reserveSlots(this._slots, count);
    this._slots = r.state;
    return r.taken;
  }

  /** Free slots for settled (or abandoned) jobs. True when the poller should wake now. */
  release(count = 1): boolean {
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
