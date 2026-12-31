/**
 * Cluster-scoped job-lease registry (design: docs/design/job-lease-tracking.md, issue #1025).
 *
 * One registry per `CamundaClient` (per normalized REST address). It is the single source of
 * truth for "may this activation's UNFENCED fail/error command still be retried?". It fails
 * closed: whenever it cannot prove the activation still holds the job, the retry stops. A
 * wrong "stop" costs one non-retried command (the job times out and is re-activated); a wrong
 * "go" can fail the wrong activation. Commands carrying a lease token are fenced by the broker
 * and never consult it.
 *
 * Ordering uses a monotonic sequence (`seq`), never wall-clock: the SDK clock can return equal
 * readings. Wall-clock is used only for activation deadlines (sweep).
 * @internal
 */

import { type Clock, liveClock } from './clock';
import {
  expireLease,
  type LeaseStatus,
  maySettle,
  type SettleKind,
  settle as settleLease,
} from './contractKernel';

/**
 * Key of the activation handle: set on every activated job object received through the client
 * (and copied by object spread, so enrichment keeps it), and passed as a per-call
 * `jobCommandRetry` option to job commands.
 * @internal
 */
export const JOB_LEASE_HANDLE: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobLeaseHandle'
);

/** Operations the client hooks per HTTP attempt (mirrored by hooks/post/300). @internal */
export const LEASE_TRACKED_OPERATIONS: ReadonlySet<string> = new Set([
  'activateJobs',
  'updateJob',
  'updateJobsBatchOperation',
]);

export interface JobLeaseRegistryLimits {
  /** Total activation records kept (oldest evicted first). */
  maxRecords: number;
  /** Activation records kept per job key (oldest generations evicted first). */
  maxRecordsPerKey: number;
  /** Per-key headers kept (oldest empty headers dropped first; next registration closed). */
  maxHeaders: number;
  /** Pending invalidations kept before bounded overflow mode. */
  maxPending: number;
  /** Tombstones of swept keys kept before the sticky `historyOverflow` state. */
  maxTombstones: number;
  /** Job types with a sticky `lost` reason before `lost:overflow` fences every type. */
  maxLostTypes: number;
  /** Known batch keys tracked before further batches join `batch:overflow`. */
  maxBatches: number;
  /**
   * Maximum age (ms, wall clock) of a pending invalidation that cannot otherwise retire: an
   * `uncertain` entry (unknown-outcome update on a job never confirmed removed) or one guarding
   * records without a deadline. Once this long has passed since the key's last update settled,
   * the entry retires, so the `overflow` barrier can clear (issue #1098). The same bound ages
   * out an unknown-outcome keyless/overflowed update.
   *
   * **Opt-in; disabled by default** (`Infinity`). By default an entry retires only when the
   * job's removal or a drain is confirmed, so a retry is never permitted on a possibly stale
   * deadline. Residual risk when enabled: the client cannot bound how long the server takes to
   * process an unknown-outcome `updateJob`, and the server computes the new deadline when it
   * processes the update. An update delivered or processed after the entry aged out can still
   * shorten the lease of a later activation, which is then no longer retry-fenced. Activations
   * requested before the update settled stay fenced. Enable only if a stuck `overflow` barrier
   * is worse for you than that risk.
   */
  maxPendingAgeMs: number;
}

export const DEFAULT_JOB_LEASE_LIMITS: JobLeaseRegistryLimits = {
  maxRecords: 100_000,
  maxRecordsPerKey: 16,
  maxHeaders: 100_000,
  maxPending: 10_000,
  maxTombstones: 100_000,
  maxLostTypes: 1_000,
  maxBatches: 1_000,
  // `Infinity`, not `Number.POSITIVE_INFINITY`: a member access keeps this object (and its
  // module) in tree-shaken bundles that never use it (scripts/check-tree-shaking.mjs).
  maxPendingAgeMs: Infinity,
};

/** One activation of a job, as received by this client. @internal */
export interface ActivationHandle {
  readonly registry: JobLeaseRegistry;
  readonly jobKey: string;
  readonly jobType: string | undefined;
  readonly generation: number;
  readonly deadlineMs: number | undefined;
  /** `seq` of the activation request that delivered it. */
  readonly requestSeq: number;
  /** `seq` at receipt. */
  readonly receivedSeq: number;
  /**
   * Kernel lease status. `lost` at registration (pending invalidation, barrier, overlap) or
   * later (overlap, deadline passed, evicted); `settled` once its terminal command is
   * confirmed. Only a `held` lease may be settled by an unfenced retry (kernel `maySettle`).
   */
  lease: LeaseStatus;
}

interface KeyHeader {
  generation: number;
  invalidatedBefore: number;
  activationCount: number;
  evicted: boolean;
  /** Live activation records, oldest first. */
  records: ActivationHandle[];
  /** Most recent registration (kept even after its record is released), for overlap checks. */
  last?: { requestSeq: number; receivedSeq: number; handle: ActivationHandle };
}

interface PendingInvalidation {
  updatesInFlight: number;
  uncertain: boolean;
  lastSettledSeq: number;
  /** Wall-clock time the last update for the key settled (any outcome); ages the entry out. */
  settledAtMs?: number;
  /**
   * A `completeJob` for the key was confirmed: the job is permanently removed, so an update
   * that settles as unknown afterwards (in either acknowledgement order) cannot apply to a
   * later activation and must not restore `uncertain`.
   */
  removed?: boolean;
}

/** An activation HTTP attempt (REST poll) or an open push stream. @internal */
export interface ActivationAttempt {
  readonly seq: number;
  readonly jobType: string | undefined;
  /** A push stream: outstanding for its whole life. */
  readonly stream: boolean;
}

/** An `updateJob` / batch-update HTTP attempt. @internal */
export interface UpdateAttempt {
  readonly kind: 'job' | 'batch' | 'unrecorded';
  readonly jobKey?: string;
  readonly reason?: string;
}

const SWEEP_INTERVAL_MS = 1000;

/** Bound on how long an unfenced retry may hold its job type's activation send gate (rule 9). */
export const DEFAULT_GATE_WATCHDOG_MS = 30_000;

/** An unfenced retry in flight: activation sends for its job type wait (design 3.3 rule 9). */
interface SendGate {
  readonly jobKey: string;
  readonly jobType: string | undefined;
  done: boolean;
  cancelTimer?: () => void;
}

/** Schedules `fn` after `ms`; returns a canceller. @internal */
export type GateScheduler = (ms: number, fn: () => void) => () => void;

/**
 * Builds a scheduler on a clock's `deadline` (a liveness bound: it fires even when the clock's
 * `now` is pinned or advanced by `sleep`, so the watchdog never warps or freezes the clock).
 * @internal
 */
export function deadlineScheduler(clock: { deadline: Clock['deadline'] }): GateScheduler {
  return (ms, fn) => {
    const d = clock.deadline(ms);
    d.signal.addEventListener('abort', () => fn(), { once: true });
    return () => d.dispose();
  };
}

const defaultScheduler: GateScheduler = deadlineScheduler(liveClock);

export type AttemptOutcome = 'ok' | 'not-applied' | 'unknown';

function parseDeadline(d: unknown): number | undefined {
  if (typeof d === 'number' && Number.isFinite(d)) return d;
  if (typeof d === 'bigint') return Number(d);
  if (typeof d === 'string' && d.trim() !== '') {
    const n = /^\d+$/.test(d.trim()) ? Number(d) : Date.parse(d);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** One normalization point for job keys (`bigint`, string, branded). @internal */
export function normalizeJobKey(k: unknown): string | undefined {
  // Only scalar key shapes identify a job: an object/array (unvalidated response) does not.
  if (typeof k === 'bigint') return String(k);
  if (typeof k === 'number') return Number.isFinite(k) ? String(k) : undefined;
  if (typeof k !== 'string' || k.trim() === '') return undefined;
  return k;
}

/**
 * True when an HTTP attempt could have been applied (or activated jobs this client never
 * received): anything except a definite broker rejection (4xx, 503) or a request with
 * POSITIVE evidence it was never sent (`provablyUnsent`). An error with no status and no such
 * evidence (e.g. a successful response that failed validation or enrichment) and an error
 * carrying a success status are unknown: the broker may have applied the request.
 * @internal
 */
export function activationOutcome(err: any, provablyUnsent: boolean): AttemptOutcome {
  if (provablyUnsent) return 'not-applied';
  const status = err?.status ?? err?.response?.status;
  if (typeof status === 'number' && ((status >= 400 && status < 500) || status === 503)) {
    return 'not-applied';
  }
  return 'unknown';
}

/**
 * Client-wide registry of job activations (docs/design/job-lease-tracking.md). Decides
 * whether an unfenced failJob/throwJobError may be retried after an unknown outcome.
 * @internal
 */
export class JobLeaseRegistry {
  /** Change the pending age-out limit in place (client `configure()`), keeping all state. */
  setMaxPendingAgeMs(ms: number): void {
    this._limits = { ...this._limits, maxPendingAgeMs: ms };
  }

  private _seq = 0;
  private _generation = 0;
  private _disposed = false;
  private _limits: JobLeaseRegistryLimits;
  private readonly _now: () => number;

  private readonly _headers = new Map<string, KeyHeader>();
  private _recordCount = 0;
  /** Insertion-ordered live records, for global-cap eviction. */
  private readonly _recordOrder = new Set<ActivationHandle>();
  private readonly _byObject = new WeakMap<object, ActivationHandle>();
  /** Swept keys -> the `seq` of their last registration (overlap history survives reclaim). */
  private readonly _tombstones = new Map<string, number>();
  private _historyOverflow = false;
  /** Highest last-registration `seq` among keys whose history was dropped (tombstone cap). */
  private _droppedHistorySeq = -1;
  /**
   * Pending keys that could not retire only because an activation attempt was outstanding,
   * indexed by that blocking attempt: settling an attempt revisits only the keys it held,
   * not every pending key (once per poll for unrelated types).
   */
  private readonly _retireOnSettle = new Map<ActivationAttempt, Set<string>>();
  /** Reverse index of `_retireOnSettle`: key -> the attempt it waits on. */
  private readonly _retireBlocker = new Map<string, ActivationAttempt>();
  private readonly _gates = new Set<SendGate>();
  private _gateWaiters: Array<() => void> = [];
  private readonly _schedule: GateScheduler;
  private readonly _gateWatchdogMs: number;
  private readonly _onGateExpired?: (
    jobKey: string,
    jobType: string | undefined,
    reason: 'expired' | 'unknown'
  ) => void;
  /** Headers whose last record went away (candidates for reclaim). */
  private readonly _emptyHeaders = new Set<string>();
  /**
   * Empty headers kept only by a pending invalidation. Parked here instead of in
   * `_emptyHeaders` so sweeps never rescan them; moved back when the pending entry retires.
   */
  private readonly _pinnedEmpty = new Set<string>();
  private _lastSweepAt = Number.NEGATIVE_INFINITY;

  private readonly _pending = new Map<string, PendingInvalidation>();
  private _unrecordedInFlight = 0;
  private _unrecordedUnknown = false;
  private _lastUnrecordedSettledSeq = -1;
  /** Wall-clock time of the last unknown-outcome unrecorded update (ages `_unrecordedUnknown`). */
  private _unrecordedUnknownAtMs = 0;

  /** Barrier reasons (client-wide). */
  private readonly _barrier = new Set<string>();
  private _pendingBatches = 0;
  private _batchCount = 0;
  /**
   * `seq` of the latest lowering of a known batch's reason (rule 6). Every activation whose
   * request was sent before it stays closed: it was outstanding or registered while the batch
   * could still change its timeout.
   */
  private _batchLoweredSeq = -1;
  /** Known batches whose reason completion polling may still lower (not cancelled). */
  private readonly _lowerableBatches = new Set<string>();
  /** Aborted on disposal: stops batch-completion polling bound to this registry. */
  private readonly _disposeController = new AbortController();

  /** Outstanding activation attempts (REST polls and open streams). */
  private readonly _outstanding = new Set<ActivationAttempt>();
  private readonly _lostTypes = new Set<string>();
  private _lostOverflow = false;

  constructor(opts: {
    now: () => number;
    limits?: Partial<JobLeaseRegistryLimits>;
    /** Timer for the send-gate watchdog (the client passes its injectable clock). */
    schedule?: GateScheduler;
    gateWatchdogMs?: number;
    /** Called once per gate that expired with an unknown outcome (warn-level log). */
    onGateExpired?: (
      jobKey: string,
      jobType: string | undefined,
      reason: 'expired' | 'unknown'
    ) => void;
  }) {
    this._now = opts.now;
    this._limits = { ...DEFAULT_JOB_LEASE_LIMITS, ...(opts.limits ?? {}) };
    this._schedule = opts.schedule ?? defaultScheduler;
    const w = opts.gateWatchdogMs;
    this._gateWatchdogMs =
      typeof w === 'number' && Number.isFinite(w) && w >= 0 ? w : DEFAULT_GATE_WATCHDOG_MS;
    this._onGateExpired = opts.onGateExpired;
  }

  // ------------------------------------------------------------------ lifecycle

  /** Drop all state; every handle of this registry is fenced from now on. */
  dispose(): void {
    this._disposed = true;
    this._disposeController.abort();
    this._headers.clear();
    this._recordOrder.clear();
    this._recordCount = 0;
    this._pending.clear();
    this._barrier.clear();
    this._lowerableBatches.clear();
    this._outstanding.clear();
    this._lostTypes.clear();
    this._tombstones.clear();
    this._retireOnSettle.clear();
    this._retireBlocker.clear();
    this._emptyHeaders.clear();
    this._pinnedEmpty.clear();
    for (const g of this._gates) {
      g.done = true;
      g.cancelTimer?.();
    }
    this._gates.clear();
    this._wakeGateWaiters();
  }

  get disposed(): boolean {
    return this._disposed;
  }

  private _nextSeq(): number {
    return ++this._seq;
  }

  // ------------------------------------------------------------------ activation attempts

  /** Enter an activation HTTP attempt before it is sent. */
  beginActivation(jobType: string | undefined): ActivationAttempt {
    const a: ActivationAttempt = { seq: this._nextSeq(), jobType, stream: false };
    this._outstanding.add(a);
    return a;
  }

  /**
   * Leave an activation attempt once its results are registered or it can no longer register
   * anything. An unknown outcome raises the sticky per-type `lost` reason BEFORE the attempt
   * leaves the outstanding table, so there is no instant where neither guards it.
   */
  endActivation(a: ActivationAttempt, outcome: AttemptOutcome): void {
    if (outcome === 'unknown') this._raiseLost(a.jobType);
    this._outstanding.delete(a);
    // Pending invalidations without a header (the key was never delivered) are revisited
    // here: nothing else would, and they would hold `maxPending` slots (and the overflow
    // barrier) forever.
    const held = this._retireOnSettle.get(a);
    if (held) {
      this._retireOnSettle.delete(a);
      for (const key of held) {
        if (this._retireBlocker.get(key) === a) this._retireBlocker.delete(key);
        this._tryRetire(key);
      }
    }
    this._sweep();
  }

  /** A push stream for `jobType` opened: outstanding for its whole life. Returns its closer. */
  openStream(jobType: string | undefined): { attempt: ActivationAttempt; close: () => void } {
    // A stream opened synchronously while an unfenced retry for its type is in flight cannot
    // be deferred: fail closed with the sticky `lost` fence (callers that can wait use
    // sendGateWait() first).
    if (this._gateBlocks(jobType)) this._raiseLost(jobType);
    const a: ActivationAttempt = { seq: this._nextSeq(), jobType, stream: true };
    this._outstanding.add(a);
    let closed = false;
    return {
      attempt: a,
      close: () => {
        if (closed) return;
        closed = true;
        // Stopping a stream does not prove it drained: frames the broker activated may be
        // discarded after unsubscribe. Raise `lost` first, then drop the lifetime guard.
        this.endActivation(a, 'unknown');
      },
    };
  }

  private _raiseLost(jobType: string | undefined): void {
    if (this._disposed) return;
    if (jobType === undefined) {
      this._lostOverflow = true;
      return;
    }
    if (this._lostTypes.has(jobType)) return;
    if (this._lostTypes.size >= this._limits.maxLostTypes) {
      this._lostOverflow = true;
      return;
    }
    this._lostTypes.add(jobType);
  }

  // ------------------------------------------------------------------ registration

  /** The handle registered for this job object, if any. */
  handleOf(job: unknown): ActivationHandle | undefined {
    if (!job || typeof job !== 'object') return undefined;
    const own = (job as any)[JOB_LEASE_HANDLE] as ActivationHandle | undefined;
    if (own && own.registry === this) return own;
    return this._byObject.get(job as object);
  }

  /**
   * Register an activated job at receipt. Idempotent per job object: a second call returns the
   * existing handle and assigns no new generation, so delayed processing never reorders.
   */
  register(job: object, via: ActivationAttempt | undefined): ActivationHandle | undefined {
    const existing = this.handleOf(job);
    if (existing) return existing;
    const key = normalizeJobKey((job as any).jobKey);
    if (key === undefined) return undefined;
    if (this._disposed) {
      // A late delivery for an attempt this (replaced) registry issued: attach a permanently
      // fenced handle bound here, so its commands never fall back to another endpoint's
      // registry by bare key (isRetryFenced is always true for a disposed registry).
      const jobType = typeof (job as any).type === 'string' ? (job as any).type : via?.jobType;
      const fencedHandle: ActivationHandle = {
        registry: this,
        jobKey: key,
        jobType,
        generation: 0,
        deadlineMs: parseDeadline((job as any).deadline),
        requestSeq: via?.seq ?? -1,
        receivedSeq: -1,
        lease: expireLease('held'),
      };
      this._attach(job, fencedHandle);
      return fencedHandle;
    }
    this._sweep();
    const requestSeq = via?.seq ?? -1;
    const receivedSeq = this._nextSeq();
    let header = this._headers.get(key);
    let closed = false;
    if (!header) {
      if (this._headers.size >= this._limits.maxHeaders) {
        this._dropOldestEmptyHeaders();
        if (this._headers.size >= this._limits.maxHeaders) {
          // No header slot: register closed (fail closed) WITHOUT allocating a header, so the
          // cap holds. The key's history is not kept, so record it as dropped history: bare-key
          // checks fence (historyOverflow) and older overlapping requests register closed.
          this._historyOverflow = true;
          if (receivedSeq > this._droppedHistorySeq) this._droppedHistorySeq = receivedSeq;
          const jobType = typeof (job as any).type === 'string' ? (job as any).type : via?.jobType;
          const capped: ActivationHandle = {
            registry: this,
            jobKey: key,
            jobType,
            generation: ++this._generation,
            deadlineMs: parseDeadline((job as any).deadline),
            requestSeq,
            receivedSeq,
            lease: expireLease('held'),
          };
          this._attach(job, capped);
          return capped;
        }
      }
      const tomb = this._tombstones.get(key);
      if (tomb !== undefined) this._tombstones.delete(key);
      header = {
        generation: 0,
        invalidatedBefore: 0,
        activationCount: 0,
        evicted: tomb !== undefined,
        records: [],
      };
      this._headers.set(key, header);
      // Rule 7 across reclaim: a request sent before the key's last (reclaimed) registration
      // was received overlaps it. A key whose history was dropped past the tombstone cap
      // compares against the newest dropped registration (conservative). A retained tombstone
      // does not cover registrations dropped later (header-cap rejection), so take both.
      const lastSeq = Math.max(tomb ?? -1, this._droppedHistorySeq);
      if (requestSeq < lastSeq) closed = true;
    }
    const generation = ++this._generation;
    const jobType = typeof (job as any).type === 'string' ? (job as any).type : via?.jobType;
    const handle: ActivationHandle = {
      registry: this,
      jobKey: key,
      jobType,
      generation,
      deadlineMs: parseDeadline((job as any).deadline),
      requestSeq,
      receivedSeq,
      lease: closed ? expireLease('held') : 'held',
    };
    if (this._barrier.size > 0) handle.lease = expireLease(handle.lease);
    if (requestSeq <= this._lastUnrecordedSettledSeq) handle.lease = expireLease(handle.lease);
    this._ageUnrecordedUnknown();
    if (this._unrecordedInFlight > 0 || this._unrecordedUnknown)
      handle.lease = expireLease(handle.lease);
    this._tryRetire(key);
    const pending = this._pending.get(key);
    if (pending) {
      if (pending.updatesInFlight > 0 || pending.uncertain)
        handle.lease = expireLease(handle.lease);
      if (requestSeq <= pending.lastSettledSeq) handle.lease = expireLease(handle.lease);
    }
    // Rule 7: overlapping activation requests delivering the same key are ambiguous in order.
    const last = header.last;
    if (last && requestSeq < last.receivedSeq) {
      handle.lease = expireLease(handle.lease);
      last.handle.lease = expireLease(last.handle.lease);
    }
    if (via === undefined) handle.lease = expireLease(handle.lease);
    header.generation = generation;
    header.activationCount++;
    header.last = { requestSeq, receivedSeq, handle };
    header.records.push(handle);
    this._recordOrder.add(handle);
    this._recordCount++;
    while (header.records.length > this._limits.maxRecordsPerKey) {
      this._evictRecord(header.records[0], header);
    }
    while (this._recordCount > this._limits.maxRecords) {
      const oldest = this._recordOrder.values().next().value as ActivationHandle | undefined;
      if (!oldest) break;
      const h = this._headers.get(oldest.jobKey);
      if (h) this._evictRecord(oldest, h);
      else {
        this._recordOrder.delete(oldest);
        this._recordCount--;
      }
    }
    this._attach(job, handle);
    return handle;
  }

  private _attach(job: object, handle: ActivationHandle): void {
    this._byObject.set(job, handle);
    try {
      Object.defineProperty(job, JOB_LEASE_HANDLE, {
        value: handle,
        enumerable: true, // copied by `{ ...job }` (enrichment)
        configurable: true,
        writable: true,
      });
    } catch {
      /* frozen job object: the WeakMap still resolves it */
    }
  }

  private _removeRecord(handle: ActivationHandle, header: KeyHeader): boolean {
    const i = header.records.indexOf(handle);
    if (i < 0) return false;
    header.records.splice(i, 1);
    this._recordOrder.delete(handle);
    this._recordCount--;
    if (header.records.length === 0) this._emptyHeaders.add(handle.jobKey);
    return true;
  }

  private _evictRecord(handle: ActivationHandle, header: KeyHeader): void {
    if (!this._removeRecord(handle, header)) return;
    handle.lease = expireLease(handle.lease);
    header.evicted = true;
  }

  /** The activation settled: its terminal command (`kind`) was confirmed. */
  release(handle: ActivationHandle | undefined, kind: SettleKind = 'complete'): void {
    if (!handle || handle.registry !== this || this._disposed) return;
    handle.lease = settleLease(handle.lease, kind).state;
    const header = this._headers.get(handle.jobKey);
    if (header) this._removeRecord(handle, header);
    this._sweep();
  }

  /**
   * A successful `completeJob`: the job is permanently removed, so an unknown-outcome timeout
   * update can no longer apply to a later activation. Clears `uncertain` for the key only.
   */
  confirmRemoved(jobKey: unknown): void {
    const key = normalizeJobKey(jobKey);
    if (key === undefined) return;
    const p = this._pending.get(key);
    if (p) {
      p.uncertain = false;
      p.removed = true;
    }
    this._tryRetire(key);
  }

  // ------------------------------------------------------------------ timeout updates

  /**
   * Before an `updateJob` attempt that changes the timeout is sent: close every activation of
   * the key known so far (sticky watermark) and count the attempt as in flight.
   */
  beginUpdate(jobKey: unknown): UpdateAttempt {
    const key = normalizeJobKey(jobKey);
    this._nextSeq();
    if (this._disposed || key === undefined) {
      // No key: affected set unknown → treat like an unrecorded update.
      this._unrecordedInFlight++;
      return { kind: 'unrecorded' };
    }
    const header = this._headers.get(key);
    if (header) header.invalidatedBefore = header.generation;
    let p = this._pending.get(key);
    if (!p) {
      if (this._pending.size >= this._limits.maxPending) {
        // Bounded overflow mode: no new per-key records; barrier up; counted instead.
        this._barrier.add('overflow');
        this._unrecordedInFlight++;
        return { kind: 'unrecorded', jobKey: key };
      }
      p = { updatesInFlight: 0, uncertain: false, lastSettledSeq: -1 };
      this._pending.set(key, p);
    }
    p.updatesInFlight++;
    return { kind: 'job', jobKey: key };
  }

  /** Before a batch update attempt that changes timeouts is sent: raise the barrier. */
  beginBatch(): UpdateAttempt {
    this._nextSeq();
    this._pendingBatches++;
    this._barrier.add('batch:pending');
    return { kind: 'batch' };
  }

  /** An update attempt settled. `batchKey` is the created batch (batch attempts only). */
  endUpdate(u: UpdateAttempt, outcome: AttemptOutcome, batchKey?: string): void {
    const seq = this._nextSeq();
    if (this._disposed) return;
    if (u.kind === 'batch') {
      this._pendingBatches--;
      if (outcome === 'unknown') {
        this._barrier.add('batch:unknown');
      } else if (outcome === 'ok') {
        if (batchKey !== undefined && this._batchCount < this._limits.maxBatches) {
          this._batchCount++;
          // Lowered by `observeBatch` on confirmed completion (the client polls the batch
          // operation), else only by the reset rule or disposal.
          this._barrier.add(`batch:${batchKey}`);
          this._lowerableBatches.add(batchKey);
        } else {
          this._barrier.add(batchKey === undefined ? 'batch:unknown' : 'batch:overflow');
        }
      }
      // A definite rejection created no batch: nothing to keep up for it.
      if (this._pendingBatches === 0) this._barrier.delete('batch:pending');
      return;
    }
    if (u.kind === 'unrecorded') {
      this._unrecordedInFlight--;
      if (outcome === 'unknown') {
        this._unrecordedUnknown = true;
        this._unrecordedUnknownAtMs = this._now();
      }
      // An unknown outcome also advances the watermark: activations requested before it stay
      // closed after `_unrecordedUnknown` ages out.
      this._lastUnrecordedSettledSeq = seq;
      this._maybeClearOverflow();
      return;
    }
    const p = u.jobKey !== undefined ? this._pending.get(u.jobKey) : undefined;
    if (!p) return;
    p.updatesInFlight--;
    p.settledAtMs = this._now();
    if (outcome !== 'unknown') p.lastSettledSeq = seq;
    else {
      if (!p.removed) p.uncertain = true;
      // Activations requested before this settlement stay closed if the entry ages out.
      p.lastSettledSeq = seq;
    }
    this._tryRetire(u.jobKey!);
  }

  /** Aborts when this registry is disposed (reset rule): batch-completion polling stops. */
  get disposeSignal(): AbortSignal {
    return this._disposeController.signal;
  }

  /** Whether a poll of batch `batchKey` could still lower its reason (rule 6). */
  isBatchLowerable(batchKey: string): boolean {
    return !this._disposed && this._lowerableBatches.has(batchKey);
  }

  /**
   * Apply a polled status of known batch `batchKey` (rule 6). Completion evidence is a
   * non-null `endDate` and processed + failed item counts equal to the total; only that lowers
   * the batch's own reason. A cancelled batch keeps its reason sticky (a delayed partition can
   * still apply updates after the cancel is observed). Anything else, including a terminal
   * state with a null `endDate` or items left, and a suspension, keeps the reason up.
   * Returns `'lowered'` or `'sticky'` when polling can stop, `'pending'` otherwise.
   */
  observeBatch(batchKey: string, status: unknown): 'pending' | 'lowered' | 'sticky' {
    const reason = `batch:${batchKey}`;
    if (this._disposed || !this._lowerableBatches.has(batchKey)) return 'sticky';
    const s = status as any;
    if (!s || typeof s !== 'object') return 'pending';
    if (s.state === 'CANCELED') {
      this._lowerableBatches.delete(batchKey);
      return 'sticky';
    }
    const total = s.operationsTotalCount;
    const done = s.operationsCompletedCount;
    const failed = s.operationsFailedCount;
    const counted =
      typeof total === 'number' &&
      typeof done === 'number' &&
      typeof failed === 'number' &&
      done + failed === total;
    const ended = typeof s.endDate === 'string' && s.endDate.length > 0;
    if (!ended || !counted) return 'pending';
    if (s.state !== 'COMPLETED' && s.state !== 'PARTIALLY_COMPLETED' && s.state !== 'FAILED') {
      return 'pending';
    }
    this._batchLoweredSeq = this._nextSeq();
    this._lowerableBatches.delete(batchKey);
    this._barrier.delete(reason);
    return 'lowered';
  }

  private _maybeClearOverflow(): void {
    this._ageUnrecordedUnknown();
    if (!this._barrier.has('overflow')) return;
    if (this._unrecordedInFlight > 0 || this._unrecordedUnknown) return;
    if (this._pending.size >= Math.floor(this._limits.maxPending * 0.9)) return;
    this._barrier.delete('overflow');
  }

  /** Bounded lifetime of an unknown unrecorded (keyless / overflowed) update (issue #1098). */
  private _ageUnrecordedUnknown(): void {
    if (!this._unrecordedUnknown) return;
    if (this._now() - this._unrecordedUnknownAtMs >= this._limits.maxPendingAgeMs) {
      this._unrecordedUnknown = false;
    }
  }

  /** Retire a pending invalidation once nothing it guards can still be affected. */
  private _tryRetire(key: string): void {
    const p = this._pending.get(key);
    if (!p) return;
    if (p.updatesInFlight > 0) return;
    const now = this._now();
    // Bounded lifetime (issue #1098): after maxPendingAgeMs since the last settlement, an
    // unknown-outcome update and records without a deadline no longer hold the entry.
    const aged = p.settledAtMs !== undefined && now - p.settledAtMs >= this._limits.maxPendingAgeMs;
    if (p.uncertain && !aged) return;
    const header = this._headers.get(key);
    // A confirmed-removed job cannot be affected by the update, whatever its records' deadlines.
    if (header && !p.removed) {
      for (const r of header.records) {
        if (r.requestSeq <= p.lastSettledSeq) {
          if (r.deadlineMs === undefined ? !aged : r.deadlineMs > now) return;
        }
      }
    }
    for (const a of this._outstanding) {
      // Open streams are excluded: their deliveries are fenced while outstanding and by the
      // sticky `lost` reason after closure, so they need not hold pending invalidations.
      if (!a.stream && a.seq <= p.lastSettledSeq) {
        this._parkOnAttempt(key, a);
        return;
      }
    }
    this._pending.delete(key);
    this._unparkKey(key);
    if (this._pinnedEmpty.delete(key)) this._emptyHeaders.add(key);
    this._maybeClearOverflow();
  }

  private _parkOnAttempt(key: string, a: ActivationAttempt): void {
    if (this._retireBlocker.get(key) === a) return;
    this._unparkKey(key);
    this._retireBlocker.set(key, a);
    let set = this._retireOnSettle.get(a);
    if (!set) {
      set = new Set<string>();
      this._retireOnSettle.set(a, set);
    }
    set.add(key);
  }

  private _unparkKey(key: string): void {
    const a = this._retireBlocker.get(key);
    if (!a) return;
    this._retireBlocker.delete(key);
    const set = this._retireOnSettle.get(a);
    if (set) {
      set.delete(key);
      if (set.size === 0) this._retireOnSettle.delete(a);
    }
  }

  // ------------------------------------------------------------------ send gate (rule 9)

  private _gateBlocks(jobType: string | undefined): boolean {
    for (const g of this._gates) {
      if (g.jobType === undefined || jobType === undefined || g.jobType === jobType) return true;
    }
    return false;
  }

  private _wakeGateWaiters(): void {
    const ws = this._gateWaiters;
    this._gateWaiters = [];
    for (const w of ws) w();
  }

  /**
   * A promise to await before sending an activation request (REST poll, Falcon subscribe)
   * for `jobType`, or `undefined` when no unfenced retry for that type is in flight. Callers
   * loop: re-check after it resolves, then begin the activation synchronously.
   */
  sendGateWait(jobType: string | undefined): Promise<void> | undefined {
    if (this._disposed || !this._gateBlocks(jobType)) return undefined;
    return new Promise<void>((resolve) => this._gateWaiters.push(resolve));
  }

  /**
   * Arm the send gate for an unfenced retry of `jobKey` that is about to be sent (call
   * synchronously after its fence check). Activation sends for the key's job type wait until
   * the returned settle function runs: a known outcome releases the gate; an unknown one
   * raises the sticky per-type `lost` fence first. The watchdog (the command's cutoff, capped
   * by the gate bound) takes the unknown path; a settlement after expiry is ignored.
   */
  armSendGate(
    jobKey: unknown,
    jobType: string | undefined,
    cutoffMs: number | undefined
  ): ((outcome: 'known' | 'unknown') => void) & { expired: () => boolean } {
    const key = normalizeJobKey(jobKey);
    if (this._disposed || key === undefined)
      return Object.assign(() => {}, { expired: () => false });
    const g: SendGate = { jobKey: key, jobType, done: false };
    const closeGate = (outcome: 'known' | 'unknown' | 'expired') => {
      if (g.done) return;
      g.done = true;
      g.cancelTimer?.();
      // Fence before release: no instant where a poll could slip past both.
      if (outcome !== 'known') this._raiseLost(jobType);
      this._gates.delete(g);
      // Warn whenever the retry may still affect a later activation: on watchdog expiry and on
      // an unknown settlement (reset, 504, cancellation after send) alike.
      if (outcome !== 'known') {
        try {
          this._onGateExpired?.(key, jobType, outcome);
        } catch {
          /* a throwing logger must not keep the gate up */
        }
      }
      this._wakeGateWaiters();
    };
    this._gates.add(g);
    let due = this._gateWatchdogMs;
    if (typeof cutoffMs === 'number' && Number.isFinite(cutoffMs)) {
      due = Math.max(0, Math.min(due, cutoffMs - this._now()));
    }
    let expired = false;
    g.cancelTimer = this._schedule(due, () => {
      if (!g.done) expired = true;
      closeGate('expired');
    });
    // `expired()`: the watchdog lifted the gate, so activations may run again; the command
    // must not send any further retry (its send guard checks this).
    return Object.assign((outcome: 'known' | 'unknown') => closeGate(outcome), {
      expired: () => expired,
    });
  }

  /** Job type of a key's latest registration, for gating a bare-key retry. */
  keyJobType(jobKey: unknown): { known: boolean; jobType: string | undefined } {
    const key = normalizeJobKey(jobKey);
    const h = key === undefined ? undefined : this._headers.get(key);
    const last = h?.last?.handle;
    return last ? { known: true, jobType: last.jobType } : { known: false, jobType: undefined };
  }

  // ------------------------------------------------------------------ queries

  /** Any client-wide or per-type reason that fences every unfenced retry for `jobType`. */
  private _typeFenced(jobType: string | undefined): boolean {
    if (this._barrier.size > 0) return true;
    if (this._lostOverflow) return true;
    if (jobType === undefined) {
      // Unknown type: any outstanding attempt or lost reason could concern it.
      return this._outstanding.size > 0 || this._lostTypes.size > 0;
    }
    if (this._lostTypes.has(jobType)) return true;
    for (const a of this._outstanding) {
      if (a.jobType === undefined || a.jobType === jobType) return true;
    }
    return false;
  }

  /**
   * True when an unfenced fail/error retry of this activation must stop: registry dropped,
   * handle closed, record gone (released/evicted), superseded, invalidated, barrier up, or an
   * outstanding activation attempt / `lost` reason for its job type. Never looks at deadlines.
   */
  isRetryFenced(handle: ActivationHandle | undefined): boolean {
    if (!handle) return true;
    const reg = handle.registry;
    if (reg._disposed) return true;
    reg._sweep();
    if (!maySettle(handle.lease)) return true;
    // Rule 6: requested before a batch's reason was lowered → closed permanently.
    if (handle.requestSeq < reg._batchLoweredSeq) return true;
    const header = reg._headers.get(handle.jobKey);
    if (!header?.records.includes(handle)) return true;
    if (!header || header.generation !== handle.generation) return true;
    if (handle.generation <= header.invalidatedBefore) return true;
    const p = reg._pending.get(handle.jobKey);
    if (p && (p.updatesInFlight > 0 || p.uncertain || handle.requestSeq <= p.lastSettledSeq)) {
      return true;
    }
    return reg._typeFenced(handle.jobType);
  }

  /** Unknown-outcome path only: fence check plus a known deadline outside the margin. */
  mayRetryUnfenced(handle: ActivationHandle | undefined, now: number, margin: number): boolean {
    if (!handle || this.isRetryFenced(handle)) return false;
    if (!(typeof margin === 'number' && Number.isFinite(margin) && margin >= 0)) return false;
    if (handle.deadlineMs === undefined) return false;
    return now < handle.deadlineMs - margin;
  }

  /**
   * Fence decision for a call that carries only a bare `jobKey` (no activation handle):
   * - `'untracked'`: never seen by this registry — the caller keeps today's behaviour for
   *   proven-not-applied retries (compatibility path); unknown-outcome retries are refused.
   * - `'fenced'`: tracked and not provably the single open activation, or history overflowed.
   * - `'open'`: exactly one activation ever, still open and unfenced.
   */
  keyOnlyStatus(jobKey: unknown): 'untracked' | 'fenced' | 'open' {
    if (this._disposed) return 'untracked';
    this._sweep();
    if (this._historyOverflow) return 'fenced';
    const key = normalizeJobKey(jobKey);
    if (key === undefined) return 'untracked';
    const header = this._headers.get(key);
    if (!header) {
      if (this._tombstones.has(key) || this._pending.has(key)) return 'fenced';
      return 'untracked';
    }
    if (header.activationCount !== 1 || header.evicted || header.records.length !== 1) {
      return 'fenced';
    }
    return this.isRetryFenced(header.records[0]) ? 'fenced' : 'open';
  }

  // ------------------------------------------------------------------ memory bounds

  /** Lazy sweep: expired records, then empty headers (tombstoned). */
  private _sweep(force = false): void {
    if (this._disposed) return;
    const now = this._now();
    // Throttled: a full pass is O(records). Deadlines are compared at check time anyway
    // (cutoff), so a sweep up to SWEEP_INTERVAL_MS late only delays reclaiming memory.
    if (!force && now - this._lastSweepAt < SWEEP_INTERVAL_MS && now >= this._lastSweepAt) {
      this._sweepHeaders();
      return;
    }
    this._lastSweepAt = now;
    // Revisit pending invalidations: time-based retirement (record deadlines, maxPendingAgeMs)
    // has no other trigger, and a stuck entry would keep the overflow barrier up.
    if (this._pending.size > 0) {
      for (const key of [...this._pending.keys()]) {
        // Parked keys wait on an outstanding activation; endActivation() revisits them.
        if (this._retireBlocker.has(key)) continue;
        this._tryRetire(key);
      }
    }
    this._maybeClearOverflow();
    for (const r of [...this._recordOrder]) {
      if (r.deadlineMs !== undefined && r.deadlineMs <= now) {
        const h = this._headers.get(r.jobKey);
        if (h) this._evictRecord(r, h);
        else {
          this._recordOrder.delete(r);
          this._recordCount--;
        }
      }
    }
    this._sweepHeaders();
  }

  /** Reclaim headers with no records and no pending invalidation (tombstoned). */
  private _sweepHeaders(): void {
    if (this._emptyHeaders.size === 0) return;
    for (const key of [...this._emptyHeaders]) {
      const h = this._headers.get(key);
      this._emptyHeaders.delete(key);
      if (!h || h.records.length > 0) continue;
      if (this._pending.has(key)) {
        this._tryRetire(key);
        if (this._pending.has(key)) {
          // Revisited only when its pending state changes (_tryRetire), not on every sweep.
          this._pinnedEmpty.add(key);
          continue;
        }
      }
      this._headers.delete(key);
      this._tombstone(key, h);
    }
  }

  private _dropOldestEmptyHeaders(): void {
    // Walk the empty-header index, never the live headers: at saturation every header can be
    // live, and a full scan per registration would be O(maxHeaders).
    for (const key of [...this._emptyHeaders]) {
      if (this._headers.size < this._limits.maxHeaders) return;
      const h = this._headers.get(key);
      if (!h || h.records.length > 0) {
        this._emptyHeaders.delete(key);
        continue;
      }
      this._emptyHeaders.delete(key);
      if (this._pending.has(key)) {
        this._pinnedEmpty.add(key);
        continue;
      }
      this._headers.delete(key);
      this._tombstone(key, h);
    }
  }

  private _tombstone(key: string, h: KeyHeader): void {
    const lastSeq = h.last?.receivedSeq ?? -1;
    if (this._tombstones.size >= this._limits.maxTombstones) {
      // History lost: a swept key would look never-seen. Sticky until reset; later
      // registrations from requests older than any dropped registration register closed.
      this._historyOverflow = true;
      if (lastSeq > this._droppedHistorySeq) this._droppedHistorySeq = lastSeq;
      return;
    }
    this._tombstones.set(key, lastSeq);
  }

  /** Introspection for tests and diagnostics. @internal */
  stats(): {
    records: number;
    headers: number;
    pending: number;
    tombstones: number;
    barrier: string[];
    lostTypes: string[];
    lostOverflow: boolean;
    historyOverflow: boolean;
    outstanding: number;
  } {
    return {
      records: this._recordCount,
      headers: this._headers.size,
      pending: this._pending.size,
      tombstones: this._tombstones.size,
      barrier: [...this._barrier],
      lostTypes: [...this._lostTypes],
      lostOverflow: this._lostOverflow,
      historyOverflow: this._historyOverflow,
      outstanding: this._outstanding.size,
    };
  }

  /** Run a sweep now (tests). @internal */
  sweepNow(): void {
    this._sweep(true);
  }
}

/** Resolve the activation handle a job object carries, whatever registry issued it. @internal */
export function leaseHandleOf(job: unknown): ActivationHandle | undefined {
  if (!job || typeof job !== 'object') return undefined;
  const h = (job as any)[JOB_LEASE_HANDLE];
  // Structural check (not `instanceof`) so importing this helper does not pull the
  // registry class into bundles that only forward the handle (the Effect worker).
  // The client re-checks `instanceof` before it trusts a handle.
  return h && typeof h === 'object' && typeof h.registry?.isRetryFenced === 'function'
    ? h
    : undefined;
}

/**
 * Registry identity of a REST address: scheme and host are case-insensitive (lowercased by
 * URL parsing), the path is not, so a path-case change is a different endpoint and resets
 * the registry. Trailing slashes are trimmed in linear time. An unparsable address is kept
 * verbatim (any change resets: fail closed).
 * @internal
 */
export function normalizeLeaseAddress(raw: string): string {
  let s = raw.trim();
  try {
    s = new URL(s).href;
  } catch {
    /* not a URL: compare verbatim */
  }
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--;
  return s.slice(0, end);
}
