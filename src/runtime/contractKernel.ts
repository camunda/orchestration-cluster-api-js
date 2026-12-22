// Camunda contract kernel — a pure TypeScript port of the SPARK-proved state machines in
// camunda/orchestration-cluster-api-ada `src/camunda_contract.ads` / `.adb`.
//
// Every transition is a pure function `(state, args) -> { state, ...output }`: no clocks, no
// timers, no queues, no randomness. Time is an argument (`nowMs`). Waiter queues, sleeps,
// mutexes and the jitter draw stay in the adapters (BackpressureManager, JobWorker,
// executeJobCommandWithRetry). The adapters must mutate kernel state only through these
// functions — they must not keep a second copy of the arithmetic.
//
// Conformance: tests/contract-traces.test.ts replays the golden traces vendored under
// tests/contract/traces (pinned commit recorded in tests/contract/SOURCE.md).
//
// Two kernels, two counters: the HTTP permit gate (`HttpGateState`) and the worker slot
// machine (`SlotState`) are independent. Completing / failing / throwing a job never goes
// through the HTTP gate, and is never admitted against the worker activation AIMD.

// ---------------------------------------------------------------------------------------
// Ranges (Ada subtypes). Values are clamped into range at the adapter boundary.
// ---------------------------------------------------------------------------------------

export const MAX_SLOTS = 10_000; // Positive_Slots'Last / Slot_Count'Last
export const MAX_ATTEMPTS = 100; // Attempt_Count'Last
export const MAX_POSITIVE_MS = 600_000; // Positive_Ms'Last
export const MAX_RECOVERY_THRESHOLD = 10_000; // Recovery_Threshold'Last
export const GATE_MS_LAST = 1_000_000_000; // Gate_Ms'Last (wrapping clock)
export const MAX_GATE_DURATION_MS = 86_400_000; // Gate_Duration_Ms'Last
export const GATE_GENERATION_LAST = 1_000_000_000; // Gate_Generation'Last

function clampInt(v: number, lo: number, hi: number): number {
  const n = Number.isFinite(v) ? Math.trunc(v) : lo;
  return n < lo ? lo : Math.min(n, hi);
}

const idiv = (a: number, b: number) => Math.trunc(a / b);

// ---------------------------------------------------------------------------------------
// §1 Worker in-flight (activation) slots
// ---------------------------------------------------------------------------------------

export interface SlotState {
  readonly capacity: number;
  readonly inFlight: number;
  readonly stopped: boolean;
}

export function makeSlotState(capacity: number): SlotState {
  return { capacity: clampInt(capacity, 1, MAX_SLOTS), inFlight: 0, stopped: false };
}

export function freeSlots(s: SlotState): number {
  return s.capacity - s.inFlight;
}

/** `min(capacity - inFlight, permitted)`, or 0 once stopped. */
export function requestedBatchSize(s: SlotState, permitted: number): number {
  const p = clampInt(permitted, 1, MAX_SLOTS);
  const free = s.capacity - s.inFlight;
  if (s.stopped) return 0;
  return Math.min(free, p);
}

export function reserveSlots(s: SlotState, count: number): { state: SlotState; taken: number } {
  const c = clampInt(count, 0, MAX_SLOTS);
  const free = s.capacity - s.inFlight;
  if (s.stopped) return { state: s, taken: 0 };
  if (c <= free) return { state: { ...s, inFlight: s.inFlight + c }, taken: c };
  return { state: { ...s, inFlight: s.capacity }, taken: free };
}

/** Clamps at 0. `wakePoller` = not stopped and the worker was full and now has room. */
export function releaseSlots(
  s: SlotState,
  count: number
): { state: SlotState; wakePoller: boolean } {
  const c = clampInt(count, 0, MAX_SLOTS);
  const wasFull = s.inFlight === s.capacity;
  const inFlight = c >= s.inFlight ? 0 : s.inFlight - c;
  const state = { ...s, inFlight };
  return { state, wakePoller: !s.stopped && wasFull && inFlight < s.capacity };
}

export function markStopped(s: SlotState): SlotState {
  return { ...s, stopped: true };
}

export function isDrained(s: SlotState): boolean {
  return s.stopped && s.inFlight === 0;
}

// ---------------------------------------------------------------------------------------
// §2 AIMD backpressure (worker activation limit) and the RPC-scoped gate
// ---------------------------------------------------------------------------------------

export interface BackpressureState {
  readonly minLimit: number;
  readonly maxLimit: number;
  readonly currentLimit: number;
  readonly healthyStreak: number;
  readonly recoveryWindow: number;
  /** LEGACY profile: backpressure never lowers `currentLimit`. */
  readonly observeOnly: boolean;
}

/** `max(1, capacity / 4)` — the activation floor for a worker with `capacity` slots. */
export function activationFloor(capacity: number): number {
  const c = clampInt(capacity, 1, MAX_SLOTS);
  return Math.max(1, idiv(c, 4));
}

export function makeBackpressure(
  args: {
    minLimit?: number;
    maxLimit?: number;
    recoveryWindow?: number;
    observeOnly?: boolean;
  } = {}
): BackpressureState {
  const maxLimit = clampInt(args.maxLimit ?? 32, 1, MAX_SLOTS);
  const minLimit = clampInt(args.minLimit ?? 8, 1, maxLimit);
  return {
    minLimit,
    maxLimit,
    currentLimit: maxLimit,
    healthyStreak: 0,
    recoveryWindow: clampInt(args.recoveryWindow ?? 16, 1, MAX_RECOVERY_THRESHOLD),
    observeOnly: args.observeOnly ?? false,
  };
}

/** Shed ~10% (round to nearest, at least one), never below `minLimit`. Streak is kept. */
export function onBackpressure(b: BackpressureState): BackpressureState {
  if (b.observeOnly) return b;
  const reduced = Math.min(b.currentLimit - 1, idiv(b.currentLimit * 9 + 5, 10));
  return { ...b, currentLimit: Math.max(reduced, b.minLimit) };
}

/** Every `recoveryWindow` healthy calls, grow by `ceil(maxLimit / 4)` (clamped). */
export function onHealthy(b: BackpressureState): BackpressureState {
  const step = idiv(b.maxLimit + 3, 4);
  if (b.healthyStreak + 1 >= b.recoveryWindow) {
    const grown = Math.min(b.currentLimit + step, b.maxLimit);
    return { ...b, healthyStreak: 0, currentLimit: grown };
  }
  return { ...b, healthyStreak: b.healthyStreak + 1 };
}

export type RpcKind = 'activate' | 'complete' | 'fail' | 'throw';

/** Only `activate` is admitted against the AIMD limit. */
export function usesBackpressureGate(rpc: RpcKind): boolean {
  return rpc === 'activate';
}

export function admitsRpc(b: BackpressureState, rpc: RpcKind, outstanding: number): boolean {
  return rpc === 'activate' ? outstanding < b.currentLimit : true;
}

// ---------------------------------------------------------------------------------------
// §3 Job lease
// ---------------------------------------------------------------------------------------

export type LeaseStatus = 'held' | 'lost' | 'settled';
export type SettleKind = 'complete' | 'fail' | 'throw';

export function maySettle(l: LeaseStatus): boolean {
  return l === 'held';
}

export function settle(
  l: LeaseStatus,
  _kind: SettleKind
): { state: LeaseStatus; permitted: boolean } {
  const permitted = l === 'held';
  return { state: permitted ? 'settled' : l, permitted };
}

export function expireLease(l: LeaseStatus): LeaseStatus {
  return l === 'held' ? 'lost' : l;
}

// ---------------------------------------------------------------------------------------
// §4 Retry / backoff and the per-call Step decision
// ---------------------------------------------------------------------------------------

export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
}

export function isBackpressureStatus(status: number): boolean {
  return status === 429 || status === 503;
}

/** A response status that proves the request was not applied: 429 or 503. */
export function isNotAppliedStatus(status: number): boolean {
  return status === 429 || status === 503;
}

/** A response status after which the request may have been applied: any 5xx except 503. */
export function isOutcomeUnknownStatus(status: number): boolean {
  return status >= 500 && status !== 503;
}

/** Proven not applied: 429, 503, or a transport error before the request was sent (status 0). */
export function isJobCommandRetryable(status: number, requestSent: boolean): boolean {
  return status === 429 || status === 503 || (status === 0 && !requestSent);
}

/** May have been applied: a transport error after send, or any 5xx except 503. */
export function isJobCommandOutcomeUnknown(status: number, requestSent: boolean): boolean {
  return (status === 0 && requestSent) || (status >= 500 && status !== 503);
}

/** Deterministic exponential delay `baseMs * 2^(attempt-1)`, capped at `maxDelayMs`. */
export function retryDelayMs(attempt: number, baseMs: number, maxDelayMs: number): number {
  const a = clampInt(attempt, 1, MAX_ATTEMPTS);
  const base = clampInt(baseMs, 1, MAX_POSITIVE_MS);
  const max = clampInt(maxDelayMs, base, MAX_POSITIVE_MS);
  let d = base;
  for (let i = 2; i <= a; i++) {
    if (d > idiv(max, 2)) return max;
    d *= 2;
  }
  return d;
}

export type CallClass = 'ordinary' | 'jobCommand';
export type RetryCommand = 'complete' | 'fail' | 'throw';
export type RetryAction = 'done' | 'retry' | 'giveUp';
export type GiveUpReason = 'none' | 'exhausted' | 'outcomeUnknown' | 'notFound' | 'terminal';

export interface StepArgs {
  class: CallClass;
  attempt: number;
  /** HTTP status; 0 = transport error. Use a negative value for a non-HTTP, non-transport failure. */
  status: number;
  requestSent: boolean;
  maxAttempts: number;
  baseMs: number;
  maxDelayMs: number;
  command?: RetryCommand;
  /** A job lease token was sent with the command. */
  fenced?: boolean;
  /** An earlier attempt of this call had an unknown outcome. */
  sawUnknown?: boolean;
  /** Now is before `deadline - leaseMarginMs` and the `within-lease` switch is on. */
  withinCutoff?: boolean;
  /**
   * Ordinary calls only: the operation is idempotent (searches, gets, activateJobs). A
   * non-idempotent call (a create) is not retried after an unknown outcome unless
   * `retryUnknownOutcome` is set (Ada #87). Default `true`.
   */
  idempotent?: boolean;
  /** Opt-in: retry a non-idempotent call after a 0/502/504 unknown outcome. Default `false`. */
  retryUnknownOutcome?: boolean;
}

export interface RetryDecision {
  action: RetryAction;
  reason: GiveUpReason;
  delayMs: number;
  nextAttempt: number;
}

/** One retry decision for ordinary calls and job commands (contract item 7). */
export function step(args: StepArgs): RetryDecision {
  const attempt = clampInt(args.attempt, 1, MAX_ATTEMPTS);
  const maxAttempts = clampInt(args.maxAttempts, 1, MAX_ATTEMPTS);
  const baseMs = clampInt(args.baseMs, 1, MAX_POSITIVE_MS);
  const maxDelayMs = clampInt(args.maxDelayMs, baseMs, MAX_POSITIVE_MS);
  const { status, requestSent } = args;
  const command = args.command ?? 'complete';
  const fenced = args.fenced ?? false;
  const sawUnknown = args.sawUnknown ?? false;
  const withinCutoff = args.withinCutoff ?? false;

  const retryNow = (): RetryDecision => ({
    action: 'retry',
    reason: 'none',
    delayMs: retryDelayMs(attempt, baseMs, maxDelayMs),
    nextAttempt: attempt + 1,
  });
  const stop = (reason: GiveUpReason): RetryDecision => ({
    action: 'giveUp',
    reason,
    delayMs: 0,
    nextAttempt: attempt,
  });
  const success = (): RetryDecision => ({
    action: 'done',
    reason: 'none',
    delayMs: 0,
    nextAttempt: attempt,
  });

  const unknownNow = sawUnknown || isJobCommandOutcomeUnknown(status, requestSent);
  const maySendRetry = command === 'complete' || fenced || !unknownNow || withinCutoff;

  if (status >= 200 && status <= 299) return success();

  if (args.class === 'jobCommand') {
    if (attempt > 1 && (status === 404 || (status === 409 && fenced))) return success();
    if (
      (isJobCommandRetryable(status, requestSent) ||
        isJobCommandOutcomeUnknown(status, requestSent)) &&
      maySendRetry
    ) {
      if (attempt < maxAttempts && attempt < MAX_ATTEMPTS) return retryNow();
      return stop(unknownNow ? 'outcomeUnknown' : 'exhausted');
    }
    if (status === 404) return stop('notFound');
    if (
      isJobCommandOutcomeUnknown(status, requestSent) ||
      (sawUnknown && isJobCommandRetryable(status, requestSent))
    ) {
      return stop('outcomeUnknown');
    }
    return stop('terminal');
  }

  if (!(args.idempotent ?? true)) {
    // Not idempotent (Ada #87): only a proven not-applied failure is retried, unless the
    // caller opted in to retrying 0/502/504 after an unknown outcome.
    if (
      isJobCommandRetryable(status, requestSent) ||
      ((args.retryUnknownOutcome ?? false) &&
        isRetryableStatus(status) &&
        isJobCommandOutcomeUnknown(status, requestSent))
    ) {
      if (attempt < maxAttempts && attempt < MAX_ATTEMPTS) return retryNow();
      return stop(unknownNow ? 'outcomeUnknown' : 'exhausted');
    }
    // A later rejection does not show the earlier unknown attempt was not applied.
    if (unknownNow) return stop('outcomeUnknown');
    return stop('terminal');
  }

  if (isRetryableStatus(status)) {
    if (attempt < maxAttempts && attempt < MAX_ATTEMPTS) return retryNow();
    return stop('exhausted');
  }
  return stop('terminal');
}

// ---------------------------------------------------------------------------------------
// §5 HTTP permit gate (generation-tagged permits)
// ---------------------------------------------------------------------------------------

export type GateSeverity = 'healthy' | 'soft' | 'severe';

export interface HttpGateParams {
  observeOnly: boolean;
  bootstrap: number;
  floor: number;
  softNum: number;
  softDen: number;
  severeNum: number;
  severeDen: number;
  growNum: number;
  growDen: number;
  growEnabled: boolean;
  severeThreshold: number;
  recoveryIntervalMs: number;
  recoveryStep: number;
  decayQuietMs: number;
  unlimitedAfterMs: number;
  unlimitedImmediate: boolean;
}

export interface HttpGateState extends Readonly<HttpGateParams> {
  readonly unlimited: boolean;
  readonly permitsMax: number;
  readonly inFlight: number;
  readonly carried: number;
  readonly consecutive: number;
  readonly severity: GateSeverity;
  readonly lastEventMs: number;
  readonly lastRecoverMs: number;
  readonly healthySinceMs: number;
  readonly hasHealthySince: boolean;
  readonly generation: number;
  /** Outcomes in the current recovery window (Rust SDK #203 rules). */
  readonly windowBackpressure: number;
  readonly windowHealthy: number;
  readonly lastOutcomeMs: number;
  readonly hasLastOutcome: boolean;
}

/** Returned by {@link acquirePermit}; hand it back to {@link releasePermit}. */
export interface PermitToken {
  counted: boolean;
  generation: number;
}

export const DEFAULT_HTTP_GATE_PARAMS: HttpGateParams = {
  observeOnly: false,
  bootstrap: 16,
  floor: 1,
  softNum: 7,
  softDen: 10,
  severeNum: 1,
  severeDen: 2,
  growNum: 3,
  growDen: 2,
  growEnabled: true,
  severeThreshold: 3,
  recoveryIntervalMs: 1_000,
  recoveryStep: 1,
  decayQuietMs: 2_000,
  unlimitedAfterMs: 30_000,
  unlimitedImmediate: false,
};

/** Clamp adapter-supplied knobs into the kernel's ranges. */
function normalizeGateParams(p: HttpGateParams): HttpGateParams {
  const bootstrap = clampInt(p.bootstrap, 1, MAX_SLOTS);
  const softDen = clampInt(p.softDen, 1, 100);
  const severeDen = clampInt(p.severeDen, 1, 100);
  const growDen = clampInt(p.growDen, 1, 100);
  const growNum = clampInt(p.growNum, 2, 1_000);
  return {
    observeOnly: !!p.observeOnly,
    bootstrap,
    floor: clampInt(p.floor, 1, bootstrap),
    softNum: clampInt(p.softNum, 1, softDen),
    softDen,
    severeNum: clampInt(p.severeNum, 1, severeDen),
    severeDen,
    growNum,
    growDen,
    growEnabled: !!p.growEnabled && growNum > growDen,
    severeThreshold: clampInt(p.severeThreshold, 1, MAX_RECOVERY_THRESHOLD),
    recoveryIntervalMs: clampInt(p.recoveryIntervalMs, 1, MAX_GATE_DURATION_MS),
    recoveryStep: clampInt(p.recoveryStep, 0, MAX_SLOTS),
    decayQuietMs: clampInt(p.decayQuietMs, 1, MAX_GATE_DURATION_MS),
    unlimitedAfterMs: clampInt(p.unlimitedAfterMs, 1, MAX_GATE_DURATION_MS),
    unlimitedImmediate: !!p.unlimitedImmediate,
  };
}

/** A new gate. It starts Unlimited. */
export function makeHttpGate(params: Partial<HttpGateParams> = {}): HttpGateState {
  const p = normalizeGateParams({ ...DEFAULT_HTTP_GATE_PARAMS, ...params });
  return {
    ...p,
    unlimited: true,
    permitsMax: p.bootstrap,
    inFlight: 0,
    carried: 0,
    consecutive: 0,
    severity: 'healthy',
    lastEventMs: 0,
    lastRecoverMs: 0,
    healthySinceMs: 0,
    hasHealthySince: false,
    generation: 0,
    windowBackpressure: 0,
    windowHealthy: 0,
    lastOutcomeMs: 0,
    hasLastOutcome: false,
  };
}

/**
 * A new gate that starts Capped at `bootstrap` (generation 0) instead of Unlimited.
 *
 * JS adapter extension: the SDK's default profiles pre-cap the gate at t=0
 * (`CAMUNDA_SDK_BACKPRESSURE_INITIAL_MAX`, default 16). Every later transition is the
 * contract's. Equivalent to the state {@link makeHttpGate} reaches on leaving Unlimited,
 * without a backpressure event (no severity change, no generation bump).
 */
export function makeCappedHttpGate(params: Partial<HttpGateParams> = {}): HttpGateState {
  const g = makeHttpGate(params);
  return g.observeOnly ? g : { ...g, unlimited: false };
}

/** Reduce an adapter clock (ms) to the kernel's wrapping `Gate_Ms` clock. */
export function toGateMs(nowMs: number): number {
  const n = Math.floor(Number.isFinite(nowMs) ? nowMs : 0);
  const m = n % (GATE_MS_LAST + 1);
  return m < 0 ? m + GATE_MS_LAST + 1 : m;
}

/** Modular distance from `since` to `now` on the wrapping `Gate_Ms` clock. */
export function elapsedMs(now: number, since: number): number {
  return now >= since ? now - since : now + (GATE_MS_LAST - since) + 1;
}

export function acquirePermit(g: HttpGateState): {
  state: HttpGateState;
  acquired: boolean;
  token: PermitToken;
} {
  const generation = g.generation;
  if (g.observeOnly || g.unlimited) {
    if (g.inFlight + g.carried < MAX_SLOTS) {
      return {
        state: { ...g, carried: g.carried + 1 },
        acquired: true,
        token: { counted: true, generation },
      };
    }
    return { state: g, acquired: false, token: { counted: false, generation } };
  }
  if (g.inFlight + g.carried < g.permitsMax) {
    return {
      state: { ...g, inFlight: g.inFlight + 1 },
      acquired: true,
      token: { counted: true, generation },
    };
  }
  return { state: g, acquired: false, token: { counted: false, generation } };
}

/**
 * Consume `token` (counted and generation as they were before the call). A second release
 * of the same token is a no-op. A previous-generation token drains `carried` only.
 */
export function releasePermit(
  g: HttpGateState,
  token: PermitToken
): { state: HttpGateState; token: PermitToken } {
  const out: PermitToken = { counted: false, generation: token.generation };
  if (!token.counted) return { state: g, token: out };
  if (g.unlimited || token.generation !== g.generation) {
    return { state: g.carried > 0 ? { ...g, carried: g.carried - 1 } : g, token: out };
  }
  if (g.inFlight > 0) return { state: { ...g, inFlight: g.inFlight - 1 }, token: out };
  if (g.carried > 0) return { state: { ...g, carried: g.carried - 1 }, token: out };
  return { state: g, token: out };
}

function scaleDown(permits: number, num: number, den: number): number {
  const raw = idiv(permits * num + den - 1, den);
  return raw < 1 ? 1 : Math.min(raw, permits);
}

function scaleUp(permits: number, num: number, den: number): number {
  const raw = idiv(permits * num + den - 1, den);
  return raw > MAX_SLOTS ? MAX_SLOTS : Math.max(raw, permits);
}

/** Window_Count'Last: saturating recovery-window counters. */
const WINDOW_COUNT_LAST = 1_000_000;
/** A window needs this many outcomes before its ratio is judged. */
export const MIN_RATIO_SAMPLES = 10;
/** A sampled window with a backpressure ratio below this percentage is recovering. */
export const LOW_RATIO_PERCENT = 10;
/** No outcome for this long drops the carried (unjudged) window. */
export const WINDOW_IDLE_RESET_MS = 10_000;

type MutableGate = { -readonly [K in keyof HttpGateState]: HttpGateState[K] };

/** Count one outcome; halve both counters first when either is full (keeps the ratio). */
function countOutcome(g: MutableGate, isBp: boolean): void {
  if (g.windowBackpressure >= WINDOW_COUNT_LAST || g.windowHealthy >= WINDOW_COUNT_LAST) {
    g.windowBackpressure = idiv(g.windowBackpressure, 2);
    g.windowHealthy = idiv(g.windowHealthy, 2);
  }
  if (isBp) g.windowBackpressure += 1;
  else g.windowHealthy += 1;
}

function clearHealthySince(g: MutableGate): void {
  g.hasHealthySince = false;
  g.healthySinceMs = 0;
}

/** Judge the window ending at this check. Resets it when sampled. */
function judgeWindow(g: MutableGate): { sampled: boolean; low: boolean } {
  const bp = g.windowBackpressure;
  const total = bp + g.windowHealthy;
  const sampled = total >= MIN_RATIO_SAMPLES;
  if (sampled) {
    g.windowBackpressure = 0;
    g.windowHealthy = 0;
  }
  return { sampled, low: sampled && bp * 100 < total * LOW_RATIO_PERCENT };
}

/** Stamp an outcome; drop a carried window after an idle gap. */
function beginOutcome(g: MutableGate, nowMs: number): void {
  if (g.hasLastOutcome && elapsedMs(nowMs, g.lastOutcomeMs) > WINDOW_IDLE_RESET_MS) {
    // Unjudged pressure must not keep a sustained-health clock alive.
    if (g.windowBackpressure > 0) clearHealthySince(g);
    g.windowBackpressure = 0;
    g.windowHealthy = 0;
  }
  g.lastOutcomeMs = nowMs;
  g.hasLastOutcome = true;
}

/**
 * While Unlimited with a sustained-health clock, lone signals are tolerated. Once per
 * recovery interval, a sampled window that is not low-ratio clears the clock, so the next
 * signal boots a cap.
 */
function judgeUnlimitedWindow(g: MutableGate, nowMs: number): void {
  if (g.observeOnly || !g.unlimited || !g.hasHealthySince) return;
  if (elapsedMs(nowMs, g.lastRecoverMs) < g.recoveryIntervalMs) return;
  g.lastRecoverMs = nowMs;
  const { sampled, low } = judgeWindow(g);
  if (sampled && !low) clearHealthySince(g);
}

/** A 429 / RESOURCE_EXHAUSTED. `nowMs` is the adapter clock on the wrapping Gate_Ms scale. */
export function onHttpBackpressure(gate: HttpGateState, nowMs: number): HttpGateState {
  const g: MutableGate = { ...gate };
  // A signal after a long silence while Unlimited is a fresh episode: expire the stale
  // sustained-health clock.
  if (g.unlimited && g.hasHealthySince && elapsedMs(nowMs, g.lastEventMs) >= g.unlimitedAfterMs) {
    clearHealthySince(g);
  }
  beginOutcome(g, nowMs);
  g.lastEventMs = nowMs;
  if (g.consecutive < Number.MAX_SAFE_INTEGER) g.consecutive += 1;
  countOutcome(g, true);
  judgeUnlimitedWindow(g, nowMs);

  // Back-to-back signals, or one already severe under the threshold, stop the clock.
  if (g.consecutive > 1 || g.consecutive >= g.severeThreshold) clearHealthySince(g);

  if (!g.observeOnly && g.unlimited && !g.hasHealthySince) {
    g.permitsMax = g.bootstrap;
    g.unlimited = false;
    g.generation += 1;
    g.windowBackpressure = 0;
    g.windowHealthy = 0;
  }

  let next: number;
  if (g.consecutive >= g.severeThreshold) {
    g.severity = 'severe';
    if (g.observeOnly || g.unlimited) return g;
    next = scaleDown(g.permitsMax, g.severeNum, g.severeDen);
  } else {
    // A trickle signal while the sustained-health clock runs is judged by the window
    // ratio: no Soft, no shrink.
    if (g.severity === 'healthy' && !g.hasHealthySince) g.severity = 'soft';
    if (g.observeOnly || g.unlimited || g.severity === 'healthy' || g.hasHealthySince) return g;
    next = scaleDown(g.permitsMax, g.softNum, g.softDen);
  }
  if (next < g.floor) next = g.floor;
  if (next < g.permitsMax) {
    const kept = Math.min(g.inFlight, next);
    g.carried += g.inFlight - kept;
    g.inFlight = kept;
    g.permitsMax = next;
  }
  return g;
}

/** Grow by at least `recoveryStep`, or by the multiplier when that is larger. */
function grownForLowWindow(g: MutableGate): number {
  let grown = Math.min(g.permitsMax + g.recoveryStep, MAX_SLOTS);
  if (g.growEnabled) grown = Math.max(grown, scaleUp(g.permitsMax, g.growNum, g.growDen));
  return grown;
}

function maybeRecover(g: MutableGate, nowMs: number): void {
  if (g.observeOnly || g.unlimited) return;
  if (elapsedMs(nowMs, g.lastRecoverMs) < g.recoveryIntervalMs) return;
  g.lastRecoverMs = nowMs;

  const { sampled, low } = judgeWindow(g);
  // A sampled window that is not low-ratio is sustained pressure.
  const worsening = sampled && !low;
  if (worsening) {
    clearHealthySince(g);
    if (g.severity === 'healthy') g.severity = 'soft';
  }

  // Quiet only counts while no unjudged signal is carried over.
  const quiet = elapsedMs(nowMs, g.lastEventMs) > g.decayQuietMs && g.windowBackpressure === 0;
  if ((quiet || low) && !worsening) {
    if (g.severity === 'severe') g.severity = 'soft';
    else if (g.severity === 'soft') g.severity = 'healthy';
    if (g.severity === 'healthy') {
      g.consecutive = 0;
      if (!g.hasHealthySince) {
        g.hasHealthySince = true;
        g.healthySinceMs = nowMs;
      }
    }
  }

  if (g.severity === 'healthy') {
    // Pending unjudged signals: hold until the window is judged.
    if (g.windowBackpressure > 0) return;
    if (
      g.hasHealthySince &&
      g.generation <= GATE_GENERATION_LAST - 2 &&
      (g.unlimitedImmediate || elapsedMs(nowMs, g.healthySinceMs) >= g.unlimitedAfterMs)
    ) {
      g.carried += g.inFlight;
      g.inFlight = 0;
      g.generation += 1;
      g.unlimited = true;
      g.windowBackpressure = 0;
      g.windowHealthy = 0;
      return;
    }
    if (low) g.permitsMax = grownForLowWindow(g);
    else if (g.growEnabled) g.permitsMax = scaleUp(g.permitsMax, g.growNum, g.growDen);
    return;
  }

  if (low) {
    g.permitsMax = grownForLowWindow(g);
    return;
  }
  // Additive recovery while not yet healthy, up to bootstrap.
  if (g.permitsMax < g.bootstrap) {
    g.permitsMax = Math.min(g.bootstrap, g.permitsMax + g.recoveryStep, MAX_SLOTS);
  }
}

/** A successful gated call. Piggy-backs time-based recovery. */
export function onHttpHealthy(gate: HttpGateState, nowMs: number): HttpGateState {
  const g: MutableGate = { ...gate };
  beginOutcome(g, nowMs);
  // A success breaks the run: consecutive counts back-to-back signals.
  g.consecutive = 0;
  if (!g.unlimited || g.hasHealthySince) countOutcome(g, false);
  judgeUnlimitedWindow(g, nowMs);
  maybeRecover(g, nowMs);
  return g;
}

export function gateIsUnlimited(g: HttpGateState): boolean {
  return g.unlimited;
}

/** 0 when Unlimited. */
export function gatePermitsMax(g: HttpGateState): number {
  return g.unlimited ? 0 : g.permitsMax;
}

export interface GateSnapshot {
  unlimited: boolean;
  permitsMax: number;
  /** Current-epoch counted permits (excludes `carried`). */
  inFlight: number;
  severity: GateSeverity;
  consecutive: number;
}

export function gateSnapshot(g: HttpGateState): GateSnapshot {
  return {
    unlimited: g.unlimited,
    permitsMax: gatePermitsMax(g),
    inFlight: g.unlimited ? 0 : g.inFlight,
    severity: g.severity,
    consecutive: g.consecutive,
  };
}

/** Floor-backoff defaults (decision gate.floor-backoff): 25 ms doubling to 2 000 ms. */
export const DEFAULT_FLOOR_BACKOFF_BASE_MS = 25;
export const DEFAULT_FLOOR_BACKOFF_CAP_MS = 2_000;

/** Equal-jitter lower bound for a delay `d`. */
export function jitterMin(d: number): number {
  return d - idiv(d, 2);
}

/** Capped at its floor. */
export function atFloor(g: HttpGateState): boolean {
  return !g.unlimited && g.permitsMax === g.floor;
}

export interface FloorBackoff {
  atFloor: boolean;
  minMs: number;
  maxMs: number;
}

/**
 * The wait before the next gated call when the gate is capped AT its floor and calls keep
 * getting backpressure. Doubles from `baseMs` to `capMs` with `consecutive`; zero when not
 * at the floor or with no signal (the permit cap paces those). The draw is the adapter's.
 */
export function gateFloorBackoff(
  g: HttpGateState,
  baseMs: number = DEFAULT_FLOOR_BACKOFF_BASE_MS,
  capMs: number = DEFAULT_FLOOR_BACKOFF_CAP_MS
): FloorBackoff {
  const floor = atFloor(g);
  if (floor && g.consecutive > 0) {
    const d = retryDelayMs(Math.min(g.consecutive, MAX_ATTEMPTS), baseMs, capMs);
    return { atFloor: true, minMs: jitterMin(d), maxMs: d };
  }
  return { atFloor: floor, minMs: 0, maxMs: 0 };
}

// ---------------------------------------------------------------------------------------
// §6 Handler settlement decision (`Decide_Handler`)
// ---------------------------------------------------------------------------------------

export type HandlerOutcome = 'returned' | 'raised' | 'commandError';
export type SettlementKind = 'complete' | 'leave' | 'fail' | 'throw';
export type HandlerCommand = 'none' | 'complete' | 'fail' | 'throw';
export type HandlerReason = 'apply' | 'leave' | 'skipLedger' | 'commandError';

export interface HandlerDecision {
  command: HandlerCommand;
  retries: number;
  reason: HandlerReason;
  suppressed: HandlerCommand;
}

/** Retries for a failJob: the asked count when given (>= 0), else `jobRetries - 1` (min 0). */
export function failRetries(askedRetries: number, jobRetries: number): number {
  if (askedRetries >= 0) return Math.trunc(askedRetries);
  return jobRetries > 0 ? Math.trunc(jobRetries) - 1 : 0;
}

/**
 * What the worker sends once a handler ends. A raised handler fails the job (never a BPMN
 * error). A command error sends nothing. A terminal ledger suppresses every command
 * (except an explicit `leave`, which sends nothing anyway).
 */
export function decideHandler(args: {
  outcome: HandlerOutcome;
  kind?: SettlementKind;
  ledgerTerminal?: boolean;
  jobRetries?: number;
  askedRetries?: number;
}): HandlerDecision {
  const kind = args.kind ?? 'complete';
  const jobRetries = Math.max(0, Math.trunc(args.jobRetries ?? 1));
  const askedRetries = Math.trunc(args.askedRetries ?? -1);
  const { outcome } = args;
  if (args.ledgerTerminal && !(outcome === 'returned' && kind === 'leave')) {
    const suppressed: HandlerCommand =
      outcome !== 'returned' || kind === 'leave' || kind === 'fail' ? 'fail' : kind;
    return { command: 'none', retries: 0, reason: 'skipLedger', suppressed };
  }
  if (outcome === 'commandError') {
    return { command: 'none', retries: 0, reason: 'commandError', suppressed: 'none' };
  }
  if (outcome === 'raised') {
    return {
      command: 'fail',
      retries: failRetries(-1, jobRetries),
      reason: 'apply',
      suppressed: 'none',
    };
  }
  switch (kind) {
    case 'complete':
      return { command: 'complete', retries: 0, reason: 'apply', suppressed: 'none' };
    case 'leave':
      return { command: 'none', retries: 0, reason: 'leave', suppressed: 'none' };
    case 'throw':
      return { command: 'throw', retries: 0, reason: 'apply', suppressed: 'none' };
    case 'fail':
      return {
        command: 'fail',
        retries: failRetries(askedRetries, jobRetries),
        reason: 'apply',
        suppressed: 'none',
      };
  }
}

// ---------------------------------------------------------------------------------------
// §7 Job-command settle lifecycle (`Command_Settle`, REST and Falcon)
// ---------------------------------------------------------------------------------------

export type SettleTransport = 'rest' | 'falcon';
export type SettlePhase = 'pending' | 'sent' | 'confirmed' | 'rejected' | 'unknown';
export type SettleEvent =
  | 'send'
  | 'ackOk'
  | 'ackRejected'
  | 'ackNotApplied'
  | 'errorBeforeSend'
  | 'errorAfterSend'
  | 'duplicateAck'
  | 'ackForUnknownCommand'
  | 'fallbackToRest'
  | 'abandon'
  | 'tick';

export interface CommandSettle {
  readonly phase: SettlePhase;
  readonly transport: SettleTransport;
  /** An earlier attempt was proven not applied. */
  readonly attempted: boolean;
  /** The slot was released (exactly once, on entering a final phase). */
  readonly released: boolean;
  /** The command counted as a completion (exactly once, on `confirmed`). */
  readonly completed: boolean;
  readonly ackTimeoutMs: number;
}

export interface SettleOutput {
  /** Free the job's slot now. True exactly once per command. */
  releaseSlot: boolean;
  /** Count one completion now. True exactly once, and only on a confirmed ack. */
  countCompleted: boolean;
  /** The event did not change the state. */
  ignored: boolean;
}

export function makeCommandSettle(
  transport: SettleTransport,
  ackTimeoutMs = 30_000
): CommandSettle {
  return {
    phase: 'pending',
    transport,
    attempted: false,
    released: false,
    completed: false,
    ackTimeoutMs: clampInt(ackTimeoutMs, 1, MAX_POSITIVE_MS),
  };
}

function isFinalSettlePhase(p: SettlePhase): boolean {
  return p === 'confirmed' || p === 'rejected' || p === 'unknown';
}

export function countsAsCompleted(c: CommandSettle): boolean {
  return c.phase === 'confirmed';
}

export function mayReleaseSlot(c: CommandSettle): boolean {
  return isFinalSettlePhase(c.phase);
}

export function maySend(c: CommandSettle): boolean {
  return c.phase === 'pending';
}

/** A resend is allowed only after an attempt proven not applied. Never after `unknown`. */
export function mayRetry(c: CommandSettle): boolean {
  return c.phase === 'pending' && c.attempted;
}

/**
 * One settle transition. A final phase (`confirmed`, `rejected`, `unknown`) absorbs every
 * later event: late or duplicate acks are ignored, and an unknown outcome is never resent.
 */
export function settleStep(
  c: CommandSettle,
  event: SettleEvent,
  elapsedMs = 0
): { state: CommandSettle; output: SettleOutput } {
  const ignored = {
    state: c,
    output: { releaseSlot: false, countCompleted: false, ignored: true },
  };
  const moved = (state: CommandSettle) => ({
    state,
    output: { releaseSlot: false, countCompleted: false, ignored: false },
  });
  const finish = (phase: 'confirmed' | 'rejected' | 'unknown') => ({
    state: { ...c, phase, released: true, completed: phase === 'confirmed' },
    output: { releaseSlot: true, countCompleted: phase === 'confirmed', ignored: false },
  });
  if (isFinalSettlePhase(c.phase)) return ignored;
  switch (event) {
    case 'send':
      return c.phase === 'pending' ? moved({ ...c, phase: 'sent' }) : ignored;
    case 'ackOk':
      return c.phase === 'sent' ? finish('confirmed') : ignored;
    case 'ackRejected':
      return c.phase === 'sent' ? finish('rejected') : ignored;
    case 'ackNotApplied':
      return c.phase === 'sent' ? moved({ ...c, phase: 'pending', attempted: true }) : ignored;
    case 'errorBeforeSend':
      return c.phase === 'pending' ? moved({ ...c, attempted: true }) : ignored;
    case 'errorAfterSend':
      return c.phase === 'sent' ? finish('unknown') : ignored;
    case 'duplicateAck':
    case 'ackForUnknownCommand':
      return ignored;
    case 'fallbackToRest':
      // The link dropped after the write: never resend.
      if (c.phase === 'sent') return finish('unknown');
      return c.transport === 'falcon' ? moved({ ...c, transport: 'rest' }) : ignored;
    case 'abandon':
      return c.phase === 'pending' ? finish('rejected') : ignored;
    case 'tick':
      return c.phase === 'sent' && elapsedMs >= c.ackTimeoutMs ? finish('unknown') : ignored;
  }
}

// ---------------------------------------------------------------------------------------
// §8 Poll pacing (`Poll_Step`, Ada §11)
// ---------------------------------------------------------------------------------------

export const DEFAULT_POLL_ERROR_BASE_MS = 2_000;
export const DEFAULT_POLL_ERROR_CAP_MS = 60_000;
export const ERROR_STREAK_LAST = 100; // Error_Streak'Last

export type ActivateErrorClass = 'auth' | 'transient';
export type PollPacing = 'immediate' | 'empty' | 'error' | 'authHold';
export type PollEvent =
  | { type: 'activateOk'; nJobs: number }
  | { type: 'activateError'; class: ActivateErrorClass }
  | { type: 'tick'; elapsedMs: number };

export interface PollState {
  readonly pollIntervalMs: number;
  readonly errorBaseMs: number;
  readonly errorCapMs: number;
  readonly streak: number;
  readonly backoffMs: number;
  readonly pacing: PollPacing;
  readonly waitMinMs: number;
  readonly waitMaxMs: number;
}

export interface PollOutput {
  minMs: number;
  maxMs: number;
  pacing: PollPacing;
  ready: boolean;
}

/** 401 / 403 are auth rejections; everything else is transient. */
export function classifyActivateError(status: number): ActivateErrorClass {
  return status === 401 || status === 403 ? 'auth' : 'transient';
}

export function makePoll(
  args: { pollIntervalMs?: number; errorBaseMs?: number; errorCapMs?: number } = {}
): PollState {
  const errorBaseMs = clampInt(args.errorBaseMs ?? DEFAULT_POLL_ERROR_BASE_MS, 1, MAX_POSITIVE_MS);
  return {
    pollIntervalMs: clampInt(args.pollIntervalMs ?? 0, 0, MAX_POSITIVE_MS),
    errorBaseMs,
    errorCapMs: clampInt(
      args.errorCapMs ?? DEFAULT_POLL_ERROR_CAP_MS,
      errorBaseMs,
      MAX_POSITIVE_MS
    ),
    streak: 0,
    backoffMs: 0,
    pacing: 'immediate',
    waitMinMs: 0,
    waitMaxMs: 0,
  };
}

/** Re-poll once at least `max(1, capacity/4)` slots are free and the worker is running. */
export function shouldRepoll(s: SlotState): boolean {
  return !s.stopped && freeSlots(s) >= activationFloor(s.capacity);
}

export function pollStep(p: PollState, e: PollEvent): { state: PollState; output: PollOutput } {
  const floor = p.pollIntervalMs;
  const floored = (d: number) => Math.max(d, floor);
  let next: PollState;
  switch (e.type) {
    case 'tick':
      return {
        state: p,
        output: {
          minMs: p.waitMinMs,
          maxMs: p.waitMaxMs,
          pacing: p.pacing,
          ready: e.elapsedMs >= p.waitMinMs,
        },
      };
    case 'activateOk':
      // The poll interval paces EMPTY polls only, never a full batch.
      next =
        e.nJobs === 0
          ? { ...p, streak: 0, backoffMs: 0, pacing: 'empty', waitMinMs: floor, waitMaxMs: floor }
          : { ...p, streak: 0, backoffMs: 0, pacing: 'immediate', waitMinMs: 0, waitMaxMs: 0 };
      break;
    case 'activateError':
      if (e.class === 'auth') {
        next = { ...p, pacing: 'authHold', waitMinMs: floor, waitMaxMs: floor };
      } else {
        const backoff =
          p.streak === 0
            ? p.errorBaseMs
            : p.backoffMs > idiv(p.errorCapMs, 2)
              ? p.errorCapMs
              : 2 * p.backoffMs;
        next = {
          ...p,
          streak: p.streak < ERROR_STREAK_LAST ? p.streak + 1 : p.streak,
          backoffMs: backoff,
          pacing: 'error',
          waitMinMs: floored(jitterMin(backoff)),
          waitMaxMs: floored(backoff),
        };
      }
      break;
  }
  return {
    state: next,
    output: {
      minMs: next.waitMinMs,
      maxMs: next.waitMaxMs,
      pacing: next.pacing,
      ready: next.waitMinMs === 0,
    },
  };
}

// ---------------------------------------------------------------------------------------
// §9 Client-scoped auth backoff (`Auth_Step`, Ada §12)
// ---------------------------------------------------------------------------------------

export const DEFAULT_AUTH_BASE_MS = 2_000;
export const DEFAULT_AUTH_CAP_MS = 60_000;

export type AuthEventKind = 'rejected' | 'requestOk' | 'transientError' | 'probe' | 'tick';

export interface AuthState {
  readonly baseMs: number;
  readonly capMs: number;
  readonly reminderMs: number;
  readonly isRejected: boolean;
  readonly streak: number;
  readonly windowMs: number;
  readonly windowStartMs: number;
  readonly probeTaken: boolean;
  readonly lastLogMs: number;
}

export interface AuthOutput {
  probeAllowed: boolean;
  logRejected: boolean;
  logRecovered: boolean;
  logReminder: boolean;
  /** How long until the window reopens (0 when not rejected). */
  waitMs: number;
}

export function makeAuthBackoff(
  args: { baseMs?: number; capMs?: number; reminderMs?: number } = {}
): AuthState {
  const baseMs = clampInt(args.baseMs ?? DEFAULT_AUTH_BASE_MS, 1, MAX_POSITIVE_MS);
  return {
    baseMs,
    capMs: clampInt(args.capMs ?? DEFAULT_AUTH_CAP_MS, baseMs, MAX_POSITIVE_MS),
    reminderMs: clampInt(args.reminderMs ?? 0, 0, MAX_POSITIVE_MS),
    isRejected: false,
    streak: 0,
    windowMs: 0,
    windowStartMs: 0,
    probeTaken: false,
    lastLogMs: 0,
  };
}

export function authStep(
  a: AuthState,
  event: AuthEventKind,
  nowMs: number
): { state: AuthState; output: AuthOutput } {
  const was = a.isRejected;
  let s: AuthState = a;
  let probeAllowed = true;
  let logReminder = false;
  const cleared: AuthState = {
    ...a,
    isRejected: false,
    streak: 0,
    windowMs: 0,
    windowStartMs: 0,
    probeTaken: false,
  };
  switch (event) {
    case 'rejected':
      if (!a.isRejected) {
        s = {
          ...a,
          isRejected: true,
          streak: 1,
          windowMs: a.baseMs,
          windowStartMs: nowMs,
          probeTaken: true,
          lastLogMs: nowMs,
        };
      } else {
        s = {
          ...a,
          windowMs: a.windowMs > idiv(a.capMs, 2) ? a.capMs : 2 * a.windowMs,
          streak: a.streak < ERROR_STREAK_LAST ? a.streak + 1 : a.streak,
          windowStartMs: nowMs,
          probeTaken: true,
        };
      }
      break;
    case 'requestOk':
      s = { ...cleared, lastLogMs: was ? nowMs : a.lastLogMs };
      break;
    case 'transientError':
      break;
    case 'probe':
      if (a.isRejected) {
        if (!a.probeTaken || elapsedMs(nowMs, a.windowStartMs) >= a.windowMs) {
          s = { ...a, windowStartMs: nowMs, probeTaken: true };
        } else {
          probeAllowed = false;
        }
      }
      break;
    case 'tick':
      if (a.isRejected && a.reminderMs > 0 && elapsedMs(nowMs, a.lastLogMs) >= a.reminderMs) {
        s = { ...a, lastLogMs: nowMs };
        logReminder = true;
      }
      break;
  }
  if (event !== 'probe') probeAllowed = !s.isRejected;
  let waitMs = 0;
  if (s.isRejected) {
    const e = elapsedMs(nowMs, s.windowStartMs);
    waitMs = e >= s.windowMs ? 0 : s.windowMs - e;
  }
  return {
    state: s,
    output: {
      probeAllowed,
      logRejected: s.isRejected && !was,
      logRecovered: was && !s.isRejected,
      logReminder,
      waitMs,
    },
  };
}

// ---------------------------------------------------------------------------------------
// §10 Call-class routing and the initiation limiter (Ada §14)
// ---------------------------------------------------------------------------------------

export const DEFAULT_INITIATION_CAP = 256;

export type SignalClass = 'activation' | 'initiation' | 'exempt';
export type SignalRoute = 'httpGate' | 'caller' | 'none';
export type InitiationOverflow = 'failFast' | 'block';
export type InitiationAdmission = 'admitted' | 'wait' | 'rejected';

/** Where a backpressure signal of class `c` goes. */
export function routeOf(c: SignalClass): SignalRoute {
  return c === 'activation' ? 'httpGate' : c === 'initiation' ? 'caller' : 'none';
}

/** Only activation outcomes move the activation HTTP gate. */
export function routeOutcome(
  g: HttpGateState,
  c: SignalClass,
  status: number,
  nowMs: number
): HttpGateState {
  if (c !== 'activation') return g;
  if (status >= 200 && status <= 299) return onHttpHealthy(g, nowMs);
  if (isBackpressureStatus(status)) return onHttpBackpressure(g, nowMs);
  return g;
}

export interface InitiationLimiterState {
  readonly enabled: boolean;
  readonly cap: number;
  readonly overflow: InitiationOverflow;
  readonly maxWaitMs: number;
  readonly inFlight: number;
}

/** Without arguments: the default, disabled limiter. */
export function makeInitiationLimiter(args?: {
  cap: number;
  overflow: InitiationOverflow;
  maxWaitMs: number;
}): InitiationLimiterState {
  if (!args) {
    return {
      enabled: false,
      cap: DEFAULT_INITIATION_CAP,
      overflow: 'failFast',
      maxWaitMs: 0,
      inFlight: 0,
    };
  }
  return {
    enabled: true,
    cap: clampInt(args.cap, 1, MAX_SLOTS),
    overflow: args.overflow,
    maxWaitMs: clampInt(args.maxWaitMs, 0, MAX_POSITIVE_MS),
    inFlight: 0,
  };
}

export function initiationAcquire(
  l: InitiationLimiterState,
  waitedMs: number
): { state: InitiationLimiterState; admission: InitiationAdmission } {
  if (!l.enabled) return { state: l, admission: 'admitted' };
  // The BLOCK deadline expired while waiting: never admit late, even if a slot freed.
  if (l.overflow === 'block' && waitedMs > 0 && waitedMs >= l.maxWaitMs) {
    return { state: l, admission: 'rejected' };
  }
  if (l.inFlight < l.cap)
    return { state: { ...l, inFlight: l.inFlight + 1 }, admission: 'admitted' };
  if (l.overflow === 'block' && waitedMs < l.maxWaitMs) return { state: l, admission: 'wait' };
  return { state: l, admission: 'rejected' };
}

export function initiationRelease(l: InitiationLimiterState): InitiationLimiterState {
  return l.inFlight > 0 ? { ...l, inFlight: l.inFlight - 1 } : l;
}

/**
 * Retry decision for an initiating call. 429 / 503 give up at once (to the caller as a
 * backpressure error) unless `retryBackpressure` is on; everything else follows `step`.
 */
export function initiationStep(args: {
  attempt: number;
  status: number;
  requestSent: boolean;
  maxAttempts: number;
  baseMs: number;
  maxDelayMs: number;
  sawUnknown?: boolean;
  retryBackpressure?: boolean;
  retryUnknownOutcome?: boolean;
}): RetryDecision {
  if (isBackpressureStatus(args.status) && !args.retryBackpressure) {
    return {
      action: 'giveUp',
      reason: args.sawUnknown ? 'outcomeUnknown' : 'terminal',
      delayMs: 0,
      nextAttempt: clampInt(args.attempt, 1, MAX_ATTEMPTS),
    };
  }
  return step({
    class: 'ordinary',
    attempt: args.attempt,
    status: args.status,
    requestSent: args.requestSent,
    maxAttempts: args.maxAttempts,
    baseMs: args.baseMs,
    maxDelayMs: args.maxDelayMs,
    sawUnknown: args.sawUnknown,
    // Initiating (create) calls are not idempotent: a 504 / lost response may have
    // created the resource, so it must never be retried blindly.
    idempotent: false,
    retryUnknownOutcome: args.retryUnknownOutcome,
  });
}

// ---------------------------------------------------------------------------------------
// §11 Falcon adapter kernel (`falconLink`, Ada §15)
//
// Frame → kernel event mapping (`mapFrame`), in-flight commands on a lost link
// (`settleOnLinkLoss`, `restResendSafe`) and the link lifecycle (`linkStep`):
//
//   probing      --probeOk--------------> up            (useFalcon)
//   probing      --probeRejected--------> restOnly      (useRest; re-probe after reprobeMs)
//   probing      --probeUnsupported-----> restOnly      (useRest; never re-probe)
//   up           --linkLost-------------> lost          (failInFlight; wait [waitMin, waitMax])
//   up           --tick (>= minUpMs)----> up            (link proved stable: reset backoff)
//   lost         --tick (>= waitMinMs)--> reconnecting  (dial)
//   reconnecting --reconnectOk----------> up            (useFalcon)
//   reconnecting --reconnectFailed------> lost          (next backoff), or after maxFailures
//                                         restOnly      (useRest, logGiveUp)
//   restOnly     --tick (>= reprobeMs)--> probing       (dial; only if supported and reprobeMs > 0)
// ---------------------------------------------------------------------------------------

/** Falcon link defaults (decision falcon.reconnect-backoff). */
export const DEFAULT_LINK_BASE_MS = 250;
export const DEFAULT_LINK_CAP_MS = 30_000;
export const DEFAULT_LINK_MAX_FAILURES = 6;
export const DEFAULT_LINK_REPROBE_MS = 30_000;
export const DEFAULT_LINK_MIN_UP_MS = 5_000;
const LINK_FAILURES_LAST = 100; // Link_Failures'Last

export type FalconFrame =
  'commandResult' | 'createResult' | 'activationResponse' | 'activationError' | 'protocolError';

export interface FrameRoute {
  class: SignalClass;
  /** The frame drives a settle event (`settle`). */
  hasSettle: boolean;
  settle: SettleEvent | null;
  /** Resend the command over REST (the engine proved it was not applied). */
  fallback: boolean;
  /** The status the routed outcome carries. */
  status: number;
  /** The frame ends the link (`linkStep` `linkLost`). */
  loseLink: boolean;
}

export function mapFrame(frame: FalconFrame, status: number): FrameRoute {
  const r = (
    cls: SignalClass,
    settle: SettleEvent | null,
    extra: Partial<FrameRoute> = {}
  ): FrameRoute => ({
    class: cls,
    hasSettle: settle !== null,
    settle,
    fallback: false,
    status,
    loseLink: false,
    ...extra,
  });
  switch (frame) {
    case 'commandResult':
      if (status >= 200 && status <= 299) return r('exempt', 'ackOk');
      if (isBackpressureStatus(status)) return r('exempt', 'ackNotApplied', { fallback: true });
      if (status >= 400 && status <= 499) return r('exempt', 'ackRejected');
      return r('exempt', 'errorAfterSend');
    case 'createResult':
      return r('initiation', null);
    case 'activationResponse':
      return r('activation', null, { status: 200 });
    case 'activationError':
      return r('activation', null);
    case 'protocolError':
      return r('exempt', null, { loseLink: true });
  }
}

/** A command still in flight when the link drops: `fallbackToRest`. */
export function settleOnLinkLoss(c: CommandSettle): {
  state: CommandSettle;
  output: SettleOutput;
} {
  return settleStep(c, 'fallbackToRest');
}

/**
 * May a command whose Falcon outcome is unknown be resent over REST after a lost link?
 * Only complete / fail carrying a job key: a duplicate is then rejected by the engine.
 */
export function restResendSafe(kind: SettleKind, hasJobKey: boolean): boolean {
  return hasJobKey && (kind === 'complete' || kind === 'fail');
}

export type LinkPhase = 'probing' | 'up' | 'lost' | 'reconnecting' | 'restOnly';
export type LinkEvent =
  | 'probeOk'
  | 'probeRejected'
  | 'probeUnsupported'
  | 'linkLost'
  | 'reconnectOk'
  | 'reconnectFailed'
  | 'tick';
export type LinkAction = 'none' | 'dial' | 'useFalcon' | 'useRest';

export interface FalconLinkState {
  readonly phase: LinkPhase;
  readonly baseMs: number;
  readonly capMs: number;
  readonly maxFailures: number;
  readonly reprobeMs: number;
  readonly minUpMs: number;
  /** The server speaks Falcon (false after `probeUnsupported`: never re-probe). */
  readonly supported: boolean;
  readonly failures: number;
  readonly backoffMs: number;
  readonly waitMinMs: number;
  readonly waitMaxMs: number;
  readonly sinceMs: number;
}

export interface LinkOutput {
  action: LinkAction;
  /** Fail every command in flight on the lost link (`settleOnLinkLoss`). */
  failInFlight: boolean;
  /** The next timed transition is due after a draw in [waitMinMs, waitMaxMs]. */
  waitMinMs: number;
  waitMaxMs: number;
  /** The link gave up after maxFailures: log it once. */
  logGiveUp: boolean;
  ignored: boolean;
}

export function makeFalconLink(
  opts: {
    baseMs?: number;
    capMs?: number;
    maxFailures?: number;
    reprobeMs?: number;
    minUpMs?: number;
    nowMs?: number;
  } = {}
): FalconLinkState {
  const baseMs = clampInt(opts.baseMs ?? DEFAULT_LINK_BASE_MS, 1, MAX_POSITIVE_MS);
  return {
    phase: 'probing',
    baseMs,
    capMs: Math.max(baseMs, clampInt(opts.capMs ?? DEFAULT_LINK_CAP_MS, 1, MAX_POSITIVE_MS)),
    maxFailures: clampInt(opts.maxFailures ?? DEFAULT_LINK_MAX_FAILURES, 1, LINK_FAILURES_LAST),
    reprobeMs: clampInt(opts.reprobeMs ?? DEFAULT_LINK_REPROBE_MS, 0, MAX_POSITIVE_MS),
    minUpMs: clampInt(opts.minUpMs ?? DEFAULT_LINK_MIN_UP_MS, 0, MAX_POSITIVE_MS),
    supported: true,
    failures: 0,
    backoffMs: 0,
    waitMinMs: 0,
    waitMaxMs: 0,
    sinceMs: toGateMs(opts.nowMs ?? 0),
  };
}

/** The link carries traffic over Falcon. */
export function usesFalcon(l: FalconLinkState): boolean {
  return l.phase === 'up';
}

/** Doubling reconnect backoff: `baseMs` first, then twice the last, capped at `capMs`. */
function nextLinkBackoff(l: FalconLinkState): number {
  return l.backoffMs === 0 ? l.baseMs : Math.min(l.capMs, l.backoffMs * 2);
}

export function linkStep(
  l: FalconLinkState,
  event: LinkEvent,
  nowMs: number
): { state: FalconLinkState; output: LinkOutput } {
  const now = toGateMs(nowMs);
  const elapsed = elapsedMs(now, l.sinceMs);
  let s = l;
  let action: LinkAction = 'none';
  let lose = false;
  let giveUp = false;
  let changed = true;
  const lostWith = (backoff: number, failures: number): FalconLinkState => ({
    ...l,
    phase: 'lost',
    failures,
    backoffMs: backoff,
    waitMinMs: jitterMin(backoff),
    waitMaxMs: backoff,
    sinceMs: now,
  });
  switch (l.phase) {
    case 'probing':
      if (event === 'probeOk') {
        s = { ...l, phase: 'up', waitMinMs: 0, waitMaxMs: 0, sinceMs: now };
        action = 'useFalcon';
      } else if (event === 'probeRejected' || event === 'probeUnsupported') {
        const again = event === 'probeRejected';
        const w = again ? l.reprobeMs : 0;
        s = {
          ...l,
          phase: 'restOnly',
          supported: again,
          failures: 0,
          backoffMs: 0,
          waitMinMs: w,
          waitMaxMs: w,
          sinceMs: now,
        };
        action = 'useRest';
      } else changed = false;
      break;
    case 'up':
      if (event === 'linkLost') {
        s = lostWith(nextLinkBackoff(l), l.failures);
        lose = true;
      } else if (event === 'tick' && elapsed >= l.minUpMs) {
        s = { ...l, failures: 0, backoffMs: 0 };
      } else changed = false;
      break;
    case 'lost':
      if (event === 'tick' && elapsed >= l.waitMinMs) {
        s = { ...l, phase: 'reconnecting', waitMinMs: 0, waitMaxMs: 0, sinceMs: now };
        action = 'dial';
      } else changed = false;
      break;
    case 'reconnecting':
      if (event === 'reconnectOk') {
        s = { ...l, phase: 'up', sinceMs: now };
        action = 'useFalcon';
      } else if (event === 'reconnectFailed') {
        if (l.failures + 1 >= l.maxFailures) {
          const w = l.supported ? l.reprobeMs : 0;
          s = {
            ...l,
            phase: 'restOnly',
            failures: 0,
            backoffMs: 0,
            waitMinMs: w,
            waitMaxMs: w,
            sinceMs: now,
          };
          action = 'useRest';
          giveUp = true;
        } else {
          s = lostWith(nextLinkBackoff(l), l.failures + 1);
        }
      } else changed = false;
      break;
    case 'restOnly':
      if (event === 'tick' && l.supported && l.reprobeMs > 0 && elapsed >= l.reprobeMs) {
        s = { ...l, phase: 'probing', waitMinMs: 0, waitMaxMs: 0, sinceMs: now };
        action = 'dial';
      } else changed = false;
      break;
  }
  return {
    state: s,
    output: {
      action,
      failInFlight: lose,
      waitMinMs: s.waitMinMs,
      waitMaxMs: s.waitMaxMs,
      logGiveUp: giveUp,
      ignored: !changed,
    },
  };
}

// ---------------------------------------------------------------------------------------
// §12 Transport pool (Ada §16, camunda/orchestration-cluster-api-ada#108)
//
// What happens between "the kernel admitted this call" and "the bytes are on the wire". A
// hidden queue inside the HTTP library (a pool smaller than the admission cap, a new socket
// per request) is the same fault as an SDK-side create queue: the caller cannot see it.
//
// Wire capacity = connections x streamsPerConnection (1 for HTTP/1.1). The pool is either
// sized from the admission cap (`makeTransportPool`: connections = ceil(cap / streams)) or
// the cap is bounded to a fixed pool (`makeBoundedTransportPool`: cap = min(cap, wire)).
// Invariants: inFlight <= cap <= wire capacity; openConnections <= connections; live calls
// (inFlight - orphanedCalls) never exceed open streams.
// ---------------------------------------------------------------------------------------

export const MAX_POOL_STREAMS = 1_000; // Pool_Streams'Last
export const MAX_POOL_CONNECTIONS = 10_000; // Pool_Connections'Last
export const RECONNECT_COUNT_LAST = 1_000_000_000; // Reconnect_Count'Last

export type TransportPoolSizing = 'fromCap' | 'boundedToPool';

export interface TransportPoolState {
  readonly connections: number;
  readonly streamsPerConnection: number;
  readonly cap: number;
  readonly overflow: InitiationOverflow;
  readonly maxWaitMs: number;
  readonly inFlight: number;
  readonly openConnections: number;
  readonly lostConnections: number;
  readonly orphanedCalls: number;
  readonly reconnects: number;
}

export function wireCapacity(connections: number, streams: number): number {
  return connections * streams;
}

/** Connections needed to carry `cap` concurrent requests: ceil(cap / streams). */
export function poolSizeFor(cap: number, streams: number): number {
  const c = clampInt(cap, 1, MAX_SLOTS);
  const s = clampInt(streams, 1, MAX_POOL_STREAMS);
  return Math.ceil(c / s);
}

function emptyPool(
  connections: number,
  streams: number,
  cap: number,
  overflow: InitiationOverflow,
  maxWaitMs: number
): TransportPoolState {
  return {
    connections,
    streamsPerConnection: streams,
    cap,
    overflow,
    maxWaitMs: clampInt(maxWaitMs, 0, MAX_POSITIVE_MS),
    inFlight: 0,
    openConnections: 0,
    lostConnections: 0,
    orphanedCalls: 0,
    reconnects: 0,
  };
}

/** Pool sized from the admission cap (the default). */
export function makeTransportPool(args: {
  cap: number;
  streamsPerConnection: number;
  overflow: InitiationOverflow;
  maxWaitMs: number;
}): TransportPoolState {
  const cap = clampInt(args.cap, 1, MAX_SLOTS);
  const streams = clampInt(args.streamsPerConnection, 1, MAX_POOL_STREAMS);
  return emptyPool(poolSizeFor(cap, streams), streams, cap, args.overflow, args.maxWaitMs);
}

/** Admission bounded to a fixed pool: cap = min(cap, wire capacity). */
export function makeBoundedTransportPool(args: {
  connections: number;
  streamsPerConnection: number;
  cap: number;
  overflow: InitiationOverflow;
  maxWaitMs: number;
}): TransportPoolState {
  const connections = clampInt(args.connections, 1, MAX_POOL_CONNECTIONS);
  const streams = clampInt(args.streamsPerConnection, 1, MAX_POOL_STREAMS);
  const cap = Math.min(clampInt(args.cap, 1, MAX_SLOTS), wireCapacity(connections, streams));
  return emptyPool(connections, streams, cap, args.overflow, args.maxWaitMs);
}

/** Calls in flight on connections that are still open. */
export function liveInFlight(p: TransportPoolState): number {
  return p.inFlight - p.orphanedCalls;
}

/** Free streams on the connections that are open now. */
export function idleStreams(p: TransportPoolState): number {
  const open = p.openConnections * p.streamsPerConnection;
  const live = liveInFlight(p);
  return open > live ? open - live : 0;
}

/**
 * Calls orphaned when one open connection closes: the reported calls, clamped to one
 * connection's streams and the live calls, but at least the live calls the remaining open
 * connections cannot carry. Pre: openConnections > 0.
 */
export function closedOrphans(p: TransportPoolState, calls: number): number {
  const live = liveInFlight(p);
  const reported = Math.min(clampInt(calls, 0, MAX_SLOTS), Math.min(p.streamsPerConnection, live));
  const remaining = (p.openConnections - 1) * p.streamsPerConnection;
  return Math.max(reported, live > remaining ? live - remaining : 0);
}

/**
 * Ask to put one call on the wire. `waitedMs`: how long it has already waited.
 * `newConnection`: the adapter opens one more connection for this call; otherwise it
 * reuses an open one.
 */
export function poolAcquire(
  p: TransportPoolState,
  waitedMs: number
): { state: TransportPoolState; admission: InitiationAdmission; newConnection: boolean } {
  const waited = Math.max(0, Math.trunc(Number.isFinite(waitedMs) ? waitedMs : 0));
  if (p.overflow === 'block' && waited > 0 && waited >= p.maxWaitMs) {
    return { state: p, admission: 'rejected', newConnection: false };
  }
  if (p.inFlight < p.cap) {
    if (idleStreams(p) === 0) {
      // Every open stream is busy and inFlight < cap <= wire capacity: a slot is free.
      const state =
        p.lostConnections > 0
          ? {
              ...p,
              openConnections: p.openConnections + 1,
              lostConnections: p.lostConnections - 1,
              reconnects: Math.min(p.reconnects + 1, RECONNECT_COUNT_LAST),
              inFlight: p.inFlight + 1,
            }
          : { ...p, openConnections: p.openConnections + 1, inFlight: p.inFlight + 1 };
      return { state, admission: 'admitted', newConnection: true };
    }
    return {
      state: { ...p, inFlight: p.inFlight + 1 },
      admission: 'admitted',
      newConnection: false,
    };
  }
  if (p.overflow === 'block' && waited < p.maxWaitMs) {
    return { state: p, admission: 'wait', newConnection: false };
  }
  return { state: p, admission: 'rejected', newConnection: false };
}

/**
 * A call is done (response, error or timeout). Its connection stays open (keep-alive).
 * `onClosedConnection`: the call's connection closed while it was in flight (it is one of
 * the orphaned calls), so its release frees no stream. Clamps at 0.
 */
export function poolRelease(p: TransportPoolState, onClosedConnection = false): TransportPoolState {
  if (onClosedConnection && p.orphanedCalls > 0) {
    return { ...p, orphanedCalls: p.orphanedCalls - 1, inFlight: p.inFlight - 1 };
  }
  if (p.inFlight > 0) {
    return {
      ...p,
      inFlight: p.inFlight - 1,
      orphanedCalls: Math.min(p.orphanedCalls, p.inFlight - 1),
    };
  }
  return p;
}

/**
 * An open connection was closed (server, idle timeout or transport error). `calls`: the
 * calls in flight on it; they stay admitted until released but no longer occupy a live
 * stream. The next connection opened replaces it and counts as a reconnect. No-op when none
 * is open.
 */
export function poolConnectionClosed(p: TransportPoolState, calls = 0): TransportPoolState {
  if (p.openConnections === 0) return p;
  return {
    ...p,
    orphanedCalls: p.orphanedCalls + closedOrphans(p, calls),
    openConnections: p.openConnections - 1,
    lostConnections: p.lostConnections + 1,
  };
}

export interface CallTiming {
  /** Admission to the request's bytes on the wire. */
  readonly queuedMs: number;
  /** Bytes on the wire to the response. */
  readonly serverMs: number;
}

/** Same definition in every SDK. Monotonic ms; pre: admittedAt <= sentAt <= respondedAt. */
export function splitTiming(
  admittedAtMs: number,
  sentAtMs: number,
  respondedAtMs: number
): CallTiming {
  const sent = Math.max(sentAtMs, admittedAtMs);
  const responded = Math.max(respondedAtMs, sent);
  return { queuedMs: sent - admittedAtMs, serverMs: responded - sent };
}

/** What a call rejected by `poolAcquire` is: a terminal job command or a user's request. */
export type PoolCallKind = 'jobCommand' | 'ordinary';

/**
 * Decision for a call that `poolAcquire` answered `rejected` (never sent; Ada
 * `Pool_Rejection_Step`, camunda/orchestration-cluster-api-ada#124, decision row
 * `transport.pool-rejected-command`).
 *
 * `jobCommand` (complete / fail / throw error): retry after `retryDelayMs(attempt)` while
 * `nowMs + delayMs < deadlineMs` (the job's lease deadline on the `nowMs` clock; 0 = unknown),
 * else give up `exhausted`. `ordinary`: the rejection is final (`terminal`). Jitter stays in
 * the adapter.
 */
export function poolRejectionStep(args: {
  kind: PoolCallKind;
  attempt: number;
  nowMs: number;
  deadlineMs: number;
  baseMs: number;
  maxDelayMs: number;
}): RetryDecision {
  const attempt = clampInt(args.attempt, 1, MAX_ATTEMPTS);
  const now = Math.max(0, Math.trunc(Number.isFinite(args.nowMs) ? args.nowMs : 0));
  const deadline = Math.max(0, Math.trunc(Number.isFinite(args.deadlineMs) ? args.deadlineMs : 0));
  const delay = retryDelayMs(attempt, args.baseMs, args.maxDelayMs);
  if (args.kind === 'ordinary') {
    return { action: 'giveUp', reason: 'terminal', delayMs: 0, nextAttempt: attempt };
  }
  if (deadline > now && delay < deadline - now) {
    return {
      action: 'retry',
      reason: 'none',
      delayMs: delay,
      nextAttempt: Math.min(attempt + 1, MAX_ATTEMPTS),
    };
  }
  return { action: 'giveUp', reason: 'exhausted', delayMs: 0, nextAttempt: attempt };
}
