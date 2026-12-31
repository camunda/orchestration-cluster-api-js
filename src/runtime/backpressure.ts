// Adaptive semaphore-based global backpressure controller.
// Escalates on broker backpressure signals and throttles the calls the kernel routes to the
// HTTP gate. Initiating calls (initiationLimiter.ts) and exempt ones (e.g. job commands) bypass it.
//
// This is the language adapter for the contract kernel's HTTP permit gate
// (src/runtime/contractKernel.ts, `Http_Gate_State` in camunda/orchestration-cluster-api-ada).
// Every permit count, scale, recovery and generation decision is made by the kernel; this
// class keeps only what the contract leaves to the adapter: the waiter queue, the sleep
// (backoff-at-floor), the clock, and logging. It must not keep a second copy of the gate
// arithmetic.

import { liveClock } from './clock';
import {
  acquirePermit,
  gateFloorBackoff,
  type HttpGateParams,
  type HttpGateState,
  isBackpressureStatus,
  MAX_GATE_DURATION_MS,
  MAX_SLOTS,
  makeCappedHttpGate,
  makeHttpGate,
  releasePermit,
  routeOutcome,
  type SignalClass,
  toGateMs,
} from './contractKernel';
import type { Logger } from './logger';
import { liveRandom, type RandomSource } from './random';

export interface BackpressureConfig {
  enabled?: boolean;
  observeOnly?: boolean; // LEGACY profile: record severity, never gate
  initialMaxConcurrency?: number | null; // null => unlimited until first backpressure
  floorConcurrency?: number; // minimum when degraded
  reduceFactor?: number; // factor applied on each backpressure event (soft)
  severeReduceFactor?: number; // factor when entering severe state
  recoveryIntervalMs?: number; // interval between passive recover steps
  recoveryStep?: number; // permits regained per interval
  severeThreshold?: number; // consecutive events to count as severe
  decayQuietMs?: number; // time with no events before reducing severity
  maxWaiters?: number; // max queued waiters before fail-fast rejection (default 1000)
  healthyRecoveryMultiplier?: number; // multiplicative increase factor when healthy (default 1.5)
  unlimitedAfterHealthyMs?: number; // return to unlimited after this many ms of healthy (default 30000)
  backoffInitialMs?: number; // initial backoff delay at floor (default 25)
  backoffMaxMs?: number; // maximum backoff delay (default 2000)
  /**
   * @deprecated Ignored. The floor backoff doubles on each consecutive backpressure signal
   * at the floor, as the contract kernel's `Gate_Floor_Backoff` decides.
   */
  backoffEscalate?: number;
}

export type BackpressureSeverity = 'healthy' | 'soft' | 'severe';

/**
 * Token returned by {@link BackpressureManager.acquire}. Hand it back to
 * {@link BackpressureManager.release}. Only a counted permit from the current
 * generation decrements occupancy: an Unlimited-era acquire, a refused
 * acquire, or a token from before a return to Unlimited is a no-op. Release
 * consumes the token (`counted` is cleared), so releasing the same object
 * twice is also a no-op.
 *
 * Matches SPARK `Http_Permit` (camunda/orchestration-cluster-api-ada#7).
 */
export interface HttpPermit {
  counted: boolean;
  generation: number;
  /**
   * Set on a permit granted while Unlimited after the kernel's slot range was exhausted.
   * The manager tracks these itself so their occupancy survives a switch to Capped.
   */
  overflow?: boolean;
}

export interface BackpressureManagerOptions {
  logger?: Logger;
  config?: BackpressureConfig;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>; // injectable for testing
  random?: RandomSource; // floor-backoff jitter draw; injectable for testing
}

interface Waiter {
  resolve: (permit: HttpPermit) => void;
  reject: (e: any) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Map a float factor (e.g. 0.7) to the kernel's integer ratio over 100. */
function percent(f: number | undefined, fallback: number): number {
  const v = typeof f === 'number' && Number.isFinite(f) ? f : fallback;
  return Math.round(v * 100);
}

export class BackpressureManager {
  private logger?: Logger;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private cfg: Required<BackpressureConfig>;
  /** Kernel state. Mutated only through contractKernel transitions. */
  private gate: HttpGateState;
  private waiters: Waiter[] = [];
  private observeOnly = false;
  private random: RandomSource;

  constructor(opts: BackpressureManagerOptions = {}) {
    this.logger = opts.logger;
    this.now = opts.now || (() => liveClock.now());
    this.sleep = opts.sleep || ((ms) => liveClock.sleep(ms));
    this.random = opts.random || liveRandom;
    this.cfg = {
      enabled: true,
      initialMaxConcurrency: null,
      floorConcurrency: 1,
      reduceFactor: 0.7,
      severeReduceFactor: 0.5,
      recoveryIntervalMs: 1000,
      recoveryStep: 1,
      severeThreshold: 3,
      decayQuietMs: 2000,
      maxWaiters: 1000,
      healthyRecoveryMultiplier: 1.5,
      unlimitedAfterHealthyMs: 30_000,
      backoffInitialMs: 25,
      backoffMaxMs: 2000,
      ...opts.config,
    } as Required<BackpressureConfig>;
    this.observeOnly = !!this.cfg.observeOnly;
    const initialMax = this.cfg.initialMaxConcurrency;
    const growNum = percent(this.cfg.healthyRecoveryMultiplier, 1.5);
    const params: Partial<HttpGateParams> = {
      observeOnly: this.observeOnly,
      // The bootstrap cap: where the gate starts when pre-capped, where it lands on the
      // first backpressure signal after Unlimited, and the ceiling of additive recovery.
      bootstrap: initialMax ?? 16,
      floor: this.cfg.floorConcurrency,
      softNum: percent(this.cfg.reduceFactor, 0.7),
      softDen: 100,
      severeNum: percent(this.cfg.severeReduceFactor, 0.5),
      severeDen: 100,
      growNum,
      growDen: 100,
      // A multiplier <= 1 means no multiplicative growth.
      growEnabled: growNum > 100,
      severeThreshold: this.cfg.severeThreshold,
      recoveryIntervalMs: this.cfg.recoveryIntervalMs,
      recoveryStep: this.cfg.recoveryStep,
      decayQuietMs: this.cfg.decayQuietMs,
      unlimitedAfterMs: this.cfg.unlimitedAfterHealthyMs,
    };
    // The kernel models gate durations up to MAX_GATE_DURATION_MS (one day) and clamps
    // longer ones. Never shorten a configured duration silently: warn so the operator sees
    // that, e.g., the gate returns to unlimited after one day rather than the configured time.
    for (const key of ['recoveryIntervalMs', 'decayQuietMs', 'unlimitedAfterHealthyMs'] as const) {
      const v = this.cfg[key];
      if (typeof v === 'number' && v > MAX_GATE_DURATION_MS) {
        this.logger?.warn?.(() => [
          'backpressure.config.clamped',
          { key, configuredMs: v, effectiveMs: MAX_GATE_DURATION_MS },
        ]);
      }
    }
    // A configured cap above the kernel's slot range (MAX_SLOTS) cannot be modelled as a
    // pre-cap without silently lowering it, so such a gate starts Unlimited: the configured
    // concurrency stays reachable, and the kernel caps (at MAX_SLOTS) only after backpressure.
    this.gate =
      initialMax !== null && initialMax !== undefined && initialMax > 0 && initialMax <= MAX_SLOTS
        ? makeCappedHttpGate(params)
        : makeHttpGate(params);
  }

  isEnabled() {
    return this.cfg.enabled !== false && !this.observeOnly;
  }

  /** True when the gate currently caps calls. */
  private capped(): boolean {
    return this.isEnabled() && !this.gate.unlimited;
  }

  getState() {
    const capped = this.capped();
    return {
      severity: this.gate.severity as BackpressureSeverity,
      consecutive: this.gate.consecutive,
      // Unlimited, observe-only and disabled all report unlimited semantics (null).
      permitsMax: capped ? this.gate.permitsMax : null,
      // Every live counted permit that counts against the cap: this epoch's in-flight plus
      // calls carried over from an earlier epoch (kernel `inFlight + carried`).
      permitsCurrent: capped ? this.gate.inFlight + this.gate.carried + this.overflowLive : 0,
      waiters: this.waiters.length,
      backoffMs: this.floorBackoff().maxMs,
    };
  }

  private log(evt: string, data: any, prevSeverity?: BackpressureSeverity) {
    // Always emit trace-level detailed event.
    this.logger?.trace?.(() => [`backpressure.${evt}`, data]);
    if (evt === 'severity') {
      const curr = data.severity as BackpressureSeverity;
      // Unhealthy boundary crossings at info: entering unhealthy (healthy->soft/severe)
      // and recovery (soft/severe->healthy). All other severity shifts at debug.
      const enteringUnhealthy = prevSeverity === 'healthy' && curr !== 'healthy';
      const recoveringHealthy = prevSeverity !== 'healthy' && curr === 'healthy';
      const level: 'info' | 'debug' = enteringUnhealthy || recoveringHealthy ? 'info' : 'debug';
      this.logger?.[level]?.(() => [
        'bp.state.change',
        { event: evt, from: prevSeverity, to: curr },
      ]);
    } else if (evt.startsWith('permits.')) {
      // Permits changes are noisy; emit at debug rather than info.
      this.logger?.debug?.(() => ['bp.state.change', { event: evt, ...data }]);
    }
  }

  /** Live permits issued beyond the kernel's slot range (see `HttpPermit.overflow`). */
  private overflowLive = 0;

  /** One kernel acquire. Returns the token when a permit was granted. */
  private tryAcquire(): HttpPermit | undefined {
    // Overflow permits still occupy capacity after a switch to Capped: admit nothing new
    // until total live occupancy drops below the cap.
    if (
      this.overflowLive > 0 &&
      this.capped() &&
      this.gate.inFlight + this.gate.carried + this.overflowLive >= this.gate.permitsMax
    ) {
      return undefined;
    }
    const r = acquirePermit(this.gate);
    this.gate = r.state;
    return r.acquired ? r.token : undefined;
  }

  /** The kernel's floor backoff range (zero unless capped at the floor under pressure). */
  private floorBackoff() {
    if (!this.capped()) return { atFloor: false, minMs: 0, maxMs: 0 };
    return gateFloorBackoff(this.gate, this.cfg.backoffInitialMs, this.cfg.backoffMaxMs);
  }

  async acquire(signal?: AbortSignal): Promise<HttpPermit> {
    // Disabled: the gate is not consulted at all.
    if (this.cfg.enabled === false && !this.observeOnly) return this.uncountedPermit();
    // Floor backoff: at the floor under repeated backpressure, pace each call. The kernel
    // decides the range; the adapter draws equal jitter within it and sleeps.
    const backoff = this.floorBackoff();
    if (backoff.maxMs > 0) {
      const ms =
        backoff.minMs + Math.floor(this.random.next() * (backoff.maxMs - backoff.minMs + 1));
      await this.sleep(ms);
    }
    // Attempt immediate acquire (Unlimited and observe-only always grant).
    const token = this.tryAcquire();
    if (token) return token;
    if (!this.capped()) {
      // Kernel saturation while uncapped: never block, but track occupancy.
      this.overflowLive++;
      return { ...this.uncountedPermit(), overflow: true };
    }
    // Fail-fast if waiter queue is at capacity
    if (this.waiters.length >= this.cfg.maxWaiters) {
      const err: any = new Error(
        `Backpressure waiter queue full (${this.cfg.maxWaiters}). Rejecting to prevent unbounded memory growth.`
      );
      err.code = 'BACKPRESSURE_QUEUE_FULL';
      throw err;
    }
    // Queue
    return new Promise<HttpPermit>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        if (signal.aborted) {
          reject(signal.reason || new Error('aborted'));
          return;
        }
        const onAbort = () => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(signal.reason || new Error('aborted'));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  /**
   * Release a permit: hand back the token `acquire()` returned. The kernel consumes
   * it (`counted` is cleared), so releasing the same token twice is a no-op, and a token
   * from an earlier generation drains only carried-over occupancy.
   */
  release(permit?: HttpPermit) {
    if (this.cfg.enabled === false && !this.observeOnly) return;
    if (!permit) return;
    if (permit.overflow) {
      permit.overflow = false;
      this.overflowLive--;
      this.wakeWaiters();
      return;
    }
    const r = releasePermit(this.gate, permit);
    this.gate = r.state;
    permit.counted = r.token.counted;
    this.wakeWaiters();
  }

  /** Admit queued waiters while the kernel grants permits. */
  private wakeWaiters() {
    while (this.waiters.length) {
      let token = this.tryAcquire();
      if (!token) {
        if (this.capped()) break;
        // Uncapped but the kernel's slot range is exhausted: a queued waiter must not
        // stay blocked after the gate leaves Capped; admit it as overflow, as acquire() would.
        this.overflowLive++;
        token = { ...this.uncountedPermit(), overflow: true };
      }
      const next = this.waiters.shift() as Waiter;
      if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
      try {
        next.resolve(token);
      } catch {
        /* ignore waiter resolve errors */
      }
    }
  }

  private uncountedPermit(): HttpPermit {
    return { counted: false, generation: this.gate.generation };
  }

  /**
   * Feed one call outcome to the gate. The kernel routes it (`routeOutcome`): only the
   * `activation` class moves the gate; initiating and exempt calls never do.
   */
  recordOutcome(cls: SignalClass, status: number) {
    if (!this.cfg.enabled && !this.observeOnly) return;
    const prev = this.gate;
    const prevMax = this.capped() ? prev.permitsMax : null;
    const hadBackoff = this.floorBackoff().maxMs > 0;
    const next = routeOutcome(prev, cls, status, toGateMs(this.now()));
    if (next === prev) return;
    this.gate = next;
    if (isBackpressureStatus(status)) {
      if (this.capped() && next.permitsMax !== prevMax) {
        this.log('permits.scale', { max: next.permitsMax });
      }
      const backoff = this.floorBackoff();
      if (backoff.maxMs > 0) this.log('backoff.escalate', { delayMs: backoff.maxMs });
      if (next.severity !== prev.severity) {
        this.log('severity', { severity: next.severity }, prev.severity);
      }
      return;
    }
    // A success resets the kernel's consecutive count, which clears the floor backoff.
    if (hadBackoff) this.log('backoff.clear', { reason: 'healthy-hint' });
    if (next.severity !== prev.severity) {
      this.log('severity', { severity: next.severity }, prev.severity);
    }
    if (!prev.unlimited && next.unlimited) {
      this.log('permits.unlimited', { reason: 'sustained-healthy' }, next.severity);
    } else if (next.permitsMax !== prev.permitsMax) {
      this.log('permits.recover', { max: next.permitsMax }, next.severity);
    }
    this.wakeWaiters();
  }

  recordBackpressure() {
    this.recordOutcome('activation', 429);
  }

  /** Called after a successful call with no backpressure classification. */
  recordHealthyHint() {
    this.recordOutcome('activation', 200);
  }
}
