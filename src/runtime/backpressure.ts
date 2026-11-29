// Adaptive semaphore-based global backpressure controller.
// Escalates on broker backpressure signals, throttles initiating operations.
// Exempt operations (e.g., job completion/failure) bypass acquire.

import { liveClock } from './clock';
import type { Logger } from './logger';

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
  backoffEscalate?: number; // backoff multiplier on each 429 at floor (default 2.0)
}

export type BackpressureSeverity = 'healthy' | 'soft' | 'severe';

/**
 * Token returned by {@link BackpressureManager.acquirePermit}. Hand it back to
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
}

export interface BackpressureManagerOptions {
  logger?: Logger;
  config?: BackpressureConfig;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>; // injectable for testing
}

interface Waiter {
  resolve: () => void;
  reject: (e: any) => void;
  signal?: AbortSignal;
}

export class BackpressureManager {
  private logger?: Logger;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private cfg: Required<BackpressureConfig>;
  private severity: BackpressureSeverity = 'healthy';
  private consecutive = 0;
  private lastEventAt = 0;
  private permitsCurrent = 0;
  private permitsMax: number | null; // null => unlimited
  /** Bumped when leaving Unlimited so pre-cap tokens cannot release a later epoch. */
  private generation = 0;
  private waiters: Waiter[] = [];
  private lastRecoverCheck = 0;
  private observeOnly = false;
  private healthySince = 0; // timestamp when severity last became healthy
  private backoffMs = 0; // current backoff delay in ms (0 = no backoff)

  constructor(opts: BackpressureManagerOptions = {}) {
    this.logger = opts.logger;
    this.now = opts.now || (() => liveClock.now());
    this.sleep = opts.sleep || ((ms) => liveClock.sleep(ms));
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
      backoffEscalate: 2.0,
      ...opts.config,
    } as Required<BackpressureConfig>;
    this.observeOnly = !!this.cfg.observeOnly;
    this.permitsMax =
      this.cfg.enabled === false || this.observeOnly ? null : this.cfg.initialMaxConcurrency; // often null
  }

  isEnabled() {
    return this.cfg.enabled !== false && !this.observeOnly;
  }

  getState() {
    return {
      severity: this.severity,
      consecutive: this.consecutive,
      // When disabled, report unlimited semantics explicitly
      permitsMax: this.cfg.enabled === false ? null : this.permitsMax,
      permitsCurrent: this.cfg.enabled === false ? 0 : this.permitsCurrent,
      waiters: this.waiters.length,
      backoffMs: this.backoffMs,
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

  /**
   * Acquire a slot without a token (stable/10 compatible signature). Pair it
   * with a token-less {@link BackpressureManager.release}. Prefer
   * {@link BackpressureManager.acquirePermit}, which returns a generation-tagged
   * token so a stale release cannot steal a live permit.
   */
  async acquire(signal?: AbortSignal): Promise<void> {
    await this.acquirePermit(signal);
  }

  async acquirePermit(signal?: AbortSignal): Promise<HttpPermit> {
    if (this.observeOnly) return this.uncountedPermit(); // never gate in observe-only mode
    if (!this.isEnabled()) return this.uncountedPermit();
    if (this.permitsMax === null) return this.uncountedPermit(); // unlimited fast path
    // Backoff-at-floor: delay before acquiring to rate-limit at floor
    if (this.backoffMs > 0) {
      await this.sleep(this.backoffMs);
      // Re-check after sleep — may have gone unlimited
      if (this.permitsMax === null) return this.uncountedPermit();
    }
    // Attempt immediate acquire
    if (this.permitsCurrent < (this.permitsMax || 0)) {
      this.permitsCurrent++;
      return this.countedPermit();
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
      const waiter: Waiter = {
        // Unlimited recovery drains waiters with occupancy reset: no slot is held.
        resolve: () =>
          resolve(this.permitsMax === null ? this.uncountedPermit() : this.countedPermit()),
        reject,
        signal,
      };
      if (signal) {
        if (signal.aborted) {
          reject(signal.reason || new Error('aborted'));
          return;
        }
        const onAbort = () => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(signal.reason || new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  /**
   * Release a permit. Without a token this is the legacy single-counter
   * decrement, kept only for compatibility with legacy `acquire()` callers
   * (recovery uses `wakeWaiters()`, not this overload). With
   * a token, only a counted permit from the current generation decrements.
   */
  release(permit?: HttpPermit) {
    if (!this.isEnabled()) return; // disabled or observeOnly (we don't track permits in observeOnly)
    if (this.permitsMax === null) return;
    if (permit !== undefined) {
      const counted = permit.counted && permit.generation === this.generation;
      permit.counted = false;
      if (!counted) return;
    }
    if (this.permitsCurrent > 0) this.permitsCurrent--;
    this.wakeWaiters();
  }

  /** Admit queued waiters up to the current cap without decrementing occupancy. */
  private wakeWaiters() {
    if (this.permitsMax === null) return;
    while (this.waiters.length && this.permitsCurrent < this.permitsMax) {
      const next = this.waiters.shift();
      if (!next) break;
      this.permitsCurrent++;
      try {
        next.resolve();
      } catch {
        /* ignore waiter resolve errors */
      }
    }
  }

  private uncountedPermit(): HttpPermit {
    return { counted: false, generation: this.generation };
  }

  private countedPermit(): HttpPermit {
    return { counted: true, generation: this.generation };
  }

  recordBackpressure() {
    if (!this.cfg.enabled && !this.observeOnly) return;
    const now = this.now();
    this.lastEventAt = now;
    this.consecutive++;
    this.healthySince = 0; // reset sustained-healthy timer on any backpressure event
    if (!this.observeOnly) {
      if (this.permitsMax === null) {
        this.permitsMax = 16;
        // New epoch: Unlimited-era (and earlier-capped) tokens must not
        // decrement this generation's occupancy. SPARK On_Http_Backpressure
        // increments Generation and leaves In_Flight at 0 because Unlimited
        // acquires never counted.
        this.generation = (this.generation + 1) >>> 0;
        this.permitsCurrent = 0;
      }
    }
    const prevSeverity = this.severity;
    if (this.consecutive >= this.cfg.severeThreshold) {
      this.severity = 'severe';
      if (!this.observeOnly) this.scalePermits(this.cfg.severeReduceFactor);
    } else if (this.severity === 'healthy') {
      this.severity = 'soft';
      if (!this.observeOnly) this.scalePermits(this.cfg.reduceFactor);
    } else if (this.severity === 'soft') {
      if (!this.observeOnly) this.scalePermits(this.cfg.reduceFactor);
    }
    // Escalate backoff when stuck at floor + severe
    if (
      !this.observeOnly &&
      this.permitsMax !== null &&
      this.permitsMax <= this.cfg.floorConcurrency &&
      this.severity === 'severe'
    ) {
      if (this.backoffMs === 0) {
        this.backoffMs = this.cfg.backoffInitialMs;
      } else {
        this.backoffMs = Math.min(this.cfg.backoffMaxMs, this.backoffMs * this.cfg.backoffEscalate);
      }
      this.log('backoff.escalate', { delayMs: this.backoffMs });
    }
    if (this.severity !== prevSeverity)
      this.log('severity', { severity: this.severity }, prevSeverity);
  }

  recordHealthyHint() {
    // Called after a successful call with no backpressure classification
    if (!this.cfg.enabled && !this.observeOnly) return;
    // Reset backoff immediately on success — server has capacity
    if (this.backoffMs > 0) {
      this.backoffMs = 0;
      this.log('backoff.clear', { reason: 'healthy-hint' });
    }
    const now = this.now();
    // Passive recovery check piggy-backed
    this.maybeRecover(now);
  }

  private scalePermits(factor: number) {
    if (this.permitsMax === null) return;
    const next = Math.max(this.cfg.floorConcurrency, Math.ceil(this.permitsMax * factor));
    if (next < this.permitsMax) {
      this.permitsMax = next;
      this.log('permits.scale', { max: this.permitsMax });
    }
  }

  private maybeRecover(now = this.now()) {
    if (this.permitsMax === null || this.observeOnly) return; // unlimited or observe-only
    if (now - this.lastRecoverCheck < this.cfg.recoveryIntervalMs) return;
    this.lastRecoverCheck = now;
    // Decay severity if quiet
    if (now - this.lastEventAt > this.cfg.decayQuietMs) {
      const prev = this.severity;
      if (this.severity === 'severe') this.severity = 'soft';
      else if (this.severity === 'soft') {
        this.severity = 'healthy';
        this.healthySince = now;
      }
      if (this.severity === 'healthy') this.consecutive = 0;
      if (prev !== this.severity) {
        // Clear backoff when severity improves
        if (this.backoffMs > 0) {
          this.backoffMs = 0;
          this.log('backoff.clear', { reason: 'severity-decay' });
        }
        this.log('severity', { severity: this.severity }, prev);
      }
    }
    // Recovery: grow permits back toward and beyond the bootstrap cap.
    // Phase 1 (soft/recovering): additive increase (+recoveryStep) up to bootstrap cap.
    // Phase 2 (healthy): multiplicative increase (×healthyRecoveryMultiplier) beyond bootstrap cap.
    // Phase 3 (sustained healthy): return to unlimited after unlimitedAfterHealthyMs.
    if (this.permitsMax !== null) {
      const bootstrapCap = this.cfg.initialMaxConcurrency ?? 16;
      if (this.severity !== 'healthy') {
        // Phase 1: additive recovery while not yet healthy
        if (this.permitsMax < bootstrapCap) {
          this.permitsMax = Math.min(bootstrapCap, this.permitsMax + this.cfg.recoveryStep);
          // Clear backoff when leaving floor
          if (this.permitsMax > this.cfg.floorConcurrency && this.backoffMs > 0) {
            this.backoffMs = 0;
            this.log('backoff.clear', { reason: 'left-floor' });
          }
          this.log('permits.recover', { max: this.permitsMax, phase: 'additive' }, this.severity);
          this.wakeWaiters();
        }
      } else {
        // Phase 3: sustained healthy → return to unlimited
        if (this.healthySince > 0 && now - this.healthySince >= this.cfg.unlimitedAfterHealthyMs) {
          this.permitsMax = null;
          this.permitsCurrent = 0;
          // New epoch so a later Capped acquire is a different generation;
          // releasing a pre-Unlimited token is then a no-op.
          this.generation = (this.generation + 1) >>> 0;
          this.backoffMs = 0;
          // Drain all waiters since we're now unlimited
          while (this.waiters.length) {
            const w = this.waiters.shift();
            try {
              w?.resolve();
            } catch {
              /* ignore */
            }
          }
          this.log('permits.unlimited', { reason: 'sustained-healthy' }, this.severity);
          return;
        }
        // Phase 2: multiplicative growth while healthy
        const next = Math.ceil(this.permitsMax * this.cfg.healthyRecoveryMultiplier);
        if (next > this.permitsMax) {
          this.permitsMax = next;
          this.log(
            'permits.recover',
            { max: this.permitsMax, phase: 'multiplicative' },
            this.severity
          );
          this.wakeWaiters();
        }
      }
    }
  }
}
