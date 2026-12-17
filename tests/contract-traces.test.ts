// Replays the Camunda contract golden traces (camunda/orchestration-cluster-api-ada
// spec/traces/*.json, vendored under tests/contract/traces at the commit recorded in
// tests/contract/SOURCE.md) against src/runtime/contractKernel.ts.
//
// For every case: construct the state from `initial`, then for each step apply `event`
// and assert `output` and the next `state` match exactly. The event carries every
// argument: no side stack, and no argument is inferred from an earlier step.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as K from '../src/runtime/contractKernel';

interface TraceStep {
  event: Record<string, any> & { type: string };
  output: Record<string, any>;
  state: Record<string, any>;
}
interface TraceCase {
  name: string;
  initial: Record<string, any>;
  steps: TraceStep[];
}
interface TraceFile {
  schemaVersion: number;
  machine: string;
  cases: TraceCase[];
}

const TRACE_DIR = join(__dirname, 'contract', 'traces');
const EXPECTED_FILES = [
  'auth.json',
  'backpressure.json',
  'handler.json',
  'http_gate.json',
  'initiation.json',
  'lease.json',
  'poll.json',
  'retry.json',
  'rpc_gate.json',
  'settle.json',
  'slots.json',
];

/** One machine adapter: build from `initial`, apply an event, project the state. */
interface Machine<S> {
  make(initial: Record<string, any>): S;
  apply(s: S, e: TraceStep['event'], initial: Record<string, any>): { state: S; output: any };
  project(s: S, expected: Record<string, any>): Record<string, any>;
}

function unknownEvent(machine: string, type: string): never {
  throw new Error(`${machine}: unknown event type '${type}'`);
}

const slots: Machine<K.SlotState> = {
  make: (i) => K.makeSlotState(i.capacity),
  apply(s, e) {
    switch (e.type) {
      case 'observe':
        return { state: s, output: { freeSlots: K.freeSlots(s), isDrained: K.isDrained(s) } };
      case 'requestedBatchSize':
        return { state: s, output: { requestedBatchSize: K.requestedBatchSize(s, e.permitted) } };
      case 'reserve': {
        const r = K.reserveSlots(s, e.count);
        return { state: r.state, output: { taken: r.taken } };
      }
      case 'release': {
        const r = K.releaseSlots(s, e.count);
        return { state: r.state, output: { wakePoller: r.wakePoller } };
      }
      case 'markStopped':
        return { state: K.markStopped(s), output: {} };
      default:
        return unknownEvent('slots', e.type);
    }
  },
  project: (s) => ({ ...s }),
};

function makeAimd(i: Record<string, any>) {
  return K.makeBackpressure({
    minLimit: i.minLimit,
    maxLimit: i.maxLimit,
    recoveryWindow: i.recoveryWindow,
    observeOnly: i.observeOnly ?? false,
  });
}

const backpressure: Machine<K.BackpressureState> = {
  make: makeAimd,
  apply(s, e) {
    switch (e.type) {
      case 'observe':
        return { state: s, output: {} };
      case 'backpressure':
        return { state: K.onBackpressure(s), output: {} };
      case 'healthy':
        return { state: K.onHealthy(s), output: {} };
      default:
        return unknownEvent('backpressure', e.type);
    }
  },
  project: (s) => ({ ...s }),
};

const rpcGate: Machine<K.BackpressureState> = {
  ...backpressure,
  apply(s, e, i) {
    if (e.type === 'admits') {
      return {
        state: s,
        output: {
          usesBackpressureGate: K.usesBackpressureGate(e.rpc),
          admitted: K.admitsRpc(s, e.rpc, e.outstanding),
        },
      };
    }
    return backpressure.apply(s, e, i);
  },
};

const lease: Machine<K.LeaseStatus> = {
  make: () => 'held',
  apply(s, e) {
    switch (e.type) {
      case 'observe':
        return { state: s, output: { maySettle: K.maySettle(s) } };
      case 'settle': {
        const r = K.settle(s, e.kind);
        return { state: r.state, output: { permitted: r.permitted } };
      }
      case 'expire':
        return { state: K.expireLease(s), output: {} };
      default:
        return unknownEvent('lease', e.type);
    }
  },
  project: (s) => ({ lease: s }),
};

const retry: Machine<null> = {
  make: () => null,
  apply(_s, e, i) {
    switch (e.type) {
      case 'classifyStatus':
        return {
          state: null,
          output: {
            isRetryable: K.isRetryableStatus(e.status),
            isBackpressure: K.isBackpressureStatus(e.status),
            // Status-only view of the kernel's applied/unknown split (request assumed sent).
            // Status 0 is a transport error, which carries no status-only classification:
            // whether it was applied depends on `requestSent` (see `classifyJobCommand`).
            notApplied: e.status !== 0 && K.isJobCommandRetryable(e.status, true),
            outcomeUnknown: e.status !== 0 && K.isJobCommandOutcomeUnknown(e.status, true),
          },
        };
      case 'classifyJobCommand':
        return {
          state: null,
          output: {
            retryable: K.isJobCommandRetryable(e.status, e.requestSent),
            outcomeUnknown: K.isJobCommandOutcomeUnknown(e.status, e.requestSent),
          },
        };
      case 'retryDelay':
        return {
          state: null,
          output: { delayMs: K.retryDelayMs(e.attempt, i.baseMs, i.maxDelayMs) },
        };
      case 'step':
        return {
          state: null,
          output: K.step({
            class: i.class,
            maxAttempts: i.maxAttempts,
            baseMs: i.baseMs,
            maxDelayMs: i.maxDelayMs,
            attempt: e.attempt,
            status: e.status,
            requestSent: e.requestSent,
            command: e.command,
            fenced: e.fenced,
            sawUnknown: e.sawUnknown,
            withinCutoff: e.withinCutoff,
            idempotent: e.idempotent,
            retryUnknownOutcome: e.retryUnknownOutcome,
          }),
        };
      default:
        return unknownEvent('retry', e.type);
    }
  },
  project: () => ({}),
};

const GATE_STATE_KEYS = [
  'observeOnly',
  'unlimited',
  'permitsMax',
  'inFlight',
  'carried',
  'floor',
  'bootstrap',
  'severity',
  'consecutive',
  'lastEventMs',
  'lastRecoverMs',
  'healthySinceMs',
  'hasHealthySince',
  'generation',
] as const;

const httpGate: Machine<K.HttpGateState> = {
  make: (i) => K.makeHttpGate({ observeOnly: i.observeOnly ?? false }),
  apply(s, e) {
    switch (e.type) {
      case 'observe': {
        const snap = K.gateSnapshot(s);
        return { state: s, output: snap };
      }
      case 'acquire': {
        const r = K.acquirePermit(s);
        return { state: r.state, output: { acquired: r.acquired, token: r.token } };
      }
      case 'release': {
        const r = K.releasePermit(s, { counted: e.counted, generation: e.generation });
        return { state: r.state, output: { token: r.token } };
      }
      case 'backpressure':
        return { state: K.onHttpBackpressure(s, e.nowMs), output: {} };
      case 'healthy':
        return { state: K.onHttpHealthy(s, e.nowMs), output: {} };
      case 'floorBackoff':
        return { state: s, output: K.httpGateFloorBackoff(s) };
      default:
        return unknownEvent('httpGate', e.type);
    }
  },
  project(s, expected) {
    const out: Record<string, any> = {};
    for (const k of GATE_STATE_KEYS) {
      // `generation` is optional in a trace state; absent means 0.
      if (k === 'generation' && !('generation' in expected)) {
        out.generationIfAbsent = s.generation;
        continue;
      }
      out[k] = s[k];
    }
    // Project every other field the trace expects too, so a field the kernel lacks shows up
    // as a kernel mismatch (undefined) rather than being silently dropped by the adapter.
    for (const k of Object.keys(expected)) {
      if (!(k in out) && k !== 'generationIfAbsent')
        out[k] = (s as unknown as Record<string, unknown>)[k];
    }
    return out;
  },
};

const handler: Machine<null> = {
  make: () => null,
  apply(_s, e) {
    if (e.type !== 'decide') return unknownEvent('handler', e.type);
    return {
      state: null,
      output: K.decideHandler({
        outcome: e.outcome,
        kind: e.kind,
        ledgerTerminal: e.ledgerTerminal,
        jobRetries: e.jobRetries,
        askedRetries: e.askedRetries,
      }),
    };
  },
  project: () => ({}),
};

const SETTLE_EVENTS = new Set<string>([
  'send',
  'ackOk',
  'ackRejected',
  'ackNotApplied',
  'errorBeforeSend',
  'errorAfterSend',
  'duplicateAck',
  'ackForUnknownCommand',
  'fallbackToRest',
  'abandon',
  'tick',
]);

const settle: Machine<K.CommandSettle> = {
  make: (i) => K.makeCommandSettle(i.transport, i.ackTimeoutMs),
  apply(s, e) {
    if (!SETTLE_EVENTS.has(e.type)) return unknownEvent('settle', e.type);
    const r = K.settleStep(s, e.type as K.SettleEvent, e.elapsedMs ?? 0);
    return {
      state: r.state,
      output: {
        ...r.output,
        countsAsCompleted: K.countsAsCompleted(r.state),
        mayReleaseSlot: K.mayReleaseSlot(r.state),
        maySend: K.maySend(r.state),
        mayRetry: K.mayRetry(r.state),
      },
    };
  },
  project: (s) => ({
    phase: s.phase,
    transport: s.transport,
    attempted: s.attempted,
    released: s.released,
    completed: s.completed,
  }),
};

const poll: Machine<K.PollState> = {
  make: (i) =>
    K.makePoll({
      pollIntervalMs: i.pollIntervalMs,
      errorBaseMs: i.errorBaseMs,
      errorCapMs: i.errorCapMs,
    }),
  apply(s, e) {
    switch (e.type) {
      case 'activateOk':
        return K.pollStep(s, { type: 'activateOk', nJobs: e.nJobs });
      case 'activateError':
        // The trace records the class the kernel derives from the status; check both.
        expect(K.classifyActivateError(e.status), 'poll: classifyActivateError').toBe(e.class);
        return K.pollStep(s, { type: 'activateError', class: e.class });
      case 'tick':
        return K.pollStep(s, { type: 'tick', elapsedMs: e.elapsedMs });
      case 'shouldRepoll': {
        let slotState = K.reserveSlots(K.makeSlotState(e.capacity), e.inFlight).state;
        if (e.stopped) slotState = K.markStopped(slotState);
        return { state: s, output: { shouldRepoll: K.shouldRepoll(slotState) } };
      }
      default:
        return unknownEvent('poll', e.type);
    }
  },
  project: (s) => ({ ...s }),
};

const AUTH_EVENTS = new Set<string>(['rejected', 'requestOk', 'transientError', 'probe', 'tick']);

const auth: Machine<K.AuthState> = {
  make: (i) => K.makeAuthBackoff({ baseMs: i.baseMs, capMs: i.capMs, reminderMs: i.reminderMs }),
  apply(s, e) {
    if (!AUTH_EVENTS.has(e.type)) return unknownEvent('auth', e.type);
    return K.authStep(s, e.type as K.AuthEventKind, e.nowMs);
  },
  project: (s) => ({
    isRejected: s.isRejected,
    streak: s.streak,
    windowMs: s.windowMs,
    windowStartMs: s.windowStartMs,
    probeTaken: s.probeTaken,
    lastLogMs: s.lastLogMs,
  }),
};

interface InitiationState {
  limiter: K.InitiationLimiterState;
  activationGate: K.HttpGateState;
}

const initiation: Machine<InitiationState> = {
  make: (i) => ({
    limiter: i.enabled
      ? K.makeInitiationLimiter({ cap: i.cap, overflow: i.overflow, maxWaitMs: i.maxWaitMs })
      : K.makeInitiationLimiter(),
    activationGate: K.makeHttpGate(),
  }),
  apply(s, e, i) {
    switch (e.type) {
      case 'acquire': {
        const r = K.initiationAcquire(s.limiter, e.waitedMs);
        return { state: { ...s, limiter: r.state }, output: { admission: r.admission } };
      }
      case 'release':
        return { state: { ...s, limiter: K.initiationRelease(s.limiter) }, output: {} };
      case 'outcome':
        return {
          state: {
            ...s,
            activationGate: K.routeOutcome(s.activationGate, e.class, e.status, e.nowMs),
          },
          output: { route: K.routeOf(e.class) },
        };
      case 'step':
        return {
          state: s,
          output: K.initiationStep({
            attempt: e.attempt,
            status: e.status,
            requestSent: e.requestSent,
            maxAttempts: i.maxAttempts,
            baseMs: i.baseMs,
            maxDelayMs: i.maxDelayMs,
            sawUnknown: e.sawUnknown,
            retryBackpressure: e.retryBackpressure,
            retryUnknownOutcome: e.retryUnknownOutcome,
          }),
        };
      default:
        return unknownEvent('initiation', e.type);
    }
  },
  project: (s) => ({ ...s.limiter, activationGate: K.gateSnapshot(s.activationGate) }),
};

const MACHINES: Record<string, Machine<any>> = {
  'slots.json': slots,
  'backpressure.json': backpressure,
  'rpc_gate.json': rpcGate,
  'lease.json': lease,
  'retry.json': retry,
  'http_gate.json': httpGate,
  'handler.json': handler,
  'settle.json': settle,
  'poll.json': poll,
  'auth.json': auth,
  'initiation.json': initiation,
};

function normalizeExpectedState(file: string, st: Record<string, any>): Record<string, any> {
  if (file === 'http_gate.json' && !('generation' in st)) {
    return { ...st, generationIfAbsent: 0 };
  }
  return st;
}

// Reviewed exception list: cases that fail against the current kernel for a known reason.
// Each runs as `it.fails`, so a case that starts passing fails the replay until its entry is
// removed here. Only the two issues below may appear on this list.
//
// https://github.com/camunda/orchestration-cluster-api-js/issues/1052 (part B): adopt Ada's http_gate kernel. The gate state at the
// pinned commit has new fields and new transitions this kernel does not have yet.
const PART_B = 'https://github.com/camunda/orchestration-cluster-api-js/issues/1052';
// https://github.com/camunda/orchestration-cluster-api-js/issues/1051 (part C): ordinary calls (creates) that end with an unknown
// outcome (502 / 504 / 500 / reset after send) give up instead of retrying, unless
// `retryUnknownOutcome` is on; `classifyStatus` reports `notApplied` / `outcomeUnknown`.
const PART_C = 'https://github.com/camunda/orchestration-cluster-api-js/issues/1051';

const KNOWN_FAILURES: Record<string, Record<string, string>> = {
  'http_gate.json': {
    'unlimited-acquire-is-free': PART_B,
    'first-backpressure-bootstraps-then-soft-scales': PART_B,
    'three-events-escalate-to-severe': PART_B,
    'scale-never-below-floor': PART_B,
    'capped-acquire-refuses-when-full': PART_B,
    'observe-only-never-caps': PART_B,
    'additive-recovery-while-window-unjudged': PART_B,
    'sustained-healthy-returns-to-unlimited': PART_B,
    'backpressure-resets-healthy-timer': PART_B,
    'lone-signal-keeps-healthy-timer': PART_B,
    'outstanding-unlimited-calls-count-after-cap': PART_B,
    'scale-down-surplus-drains-before-admit': PART_B,
    'release-never-underflows': PART_B,
    'recovery-across-clock-wrap': PART_B,
    'double-release-does-not-steal': PART_B,
    'stale-generation-does-not-touch-next-epoch': PART_B,
    'cap-reduction-preserves-occupancy': PART_B,
    'floor-backoff-doubles-at-floor-then-clears': PART_B,
    'floor-backoff-zero-while-unlimited-or-above-floor': PART_B,
    'success-resets-consecutive-so-sparse-signals-stay-soft': PART_B,
    'steady-trickle-of-backpressure-recovers': PART_B,
  },
  'retry.json': {
    'create-504-no-retry': PART_C,
    'create-502-no-retry': PART_C,
    'create-500-outcome-unknown': PART_C,
    'create-reset-after-send-no-retry': PART_C,
    'create-504-opt-in-retried': PART_C,
  },
  'initiation.json': {
    // Step 2 is a create 504 with the default settings: Ada gives up (outcome unknown).
    'default-other-statuses-follow-retry-kernel': PART_C,
  },
};

describe('contract kernel — golden trace replay', () => {
  it('vendors every trace file in the pinned corpus', () => {
    const files = readdirSync(TRACE_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();
    expect(files).toEqual(EXPECTED_FILES);
  });

  it('lists only existing cases as known failures', () => {
    for (const [file, cases] of Object.entries(KNOWN_FAILURES)) {
      const trace = JSON.parse(readFileSync(join(TRACE_DIR, file), 'utf8')) as TraceFile;
      const names = new Set(trace.cases.map((c) => c.name));
      for (const name of Object.keys(cases))
        expect(names.has(name), `${file} :: ${name}`).toBe(true);
    }
  });

  it('has an adapter for every trace file', () => {
    expect(Object.keys(MACHINES).sort()).toEqual(EXPECTED_FILES);
  });

  for (const file of EXPECTED_FILES) {
    const trace = JSON.parse(readFileSync(join(TRACE_DIR, file), 'utf8')) as TraceFile;
    const machine = MACHINES[file];
    describe(`${file} (${trace.machine})`, () => {
      it('has cases', () => {
        expect(trace.schemaVersion).toBe(1);
        expect(trace.cases.length).toBeGreaterThan(0);
      });
      for (const c of trace.cases) {
        const knownFailure = KNOWN_FAILURES[file]?.[c.name];
        const run = knownFailure ? it.fails : it;
        const title = knownFailure ? `${c.name} (known failure: ${knownFailure})` : c.name;
        run(title, () => {
          let state = machine.make(c.initial);
          c.steps.forEach((s, idx) => {
            const where = `${file} :: ${c.name} :: step ${idx} (${s.event.type})`;
            const r = machine.apply(state, s.event, c.initial);
            state = r.state;
            expect(r.output, `${where} output`).toEqual(s.output);
            expect(machine.project(state, s.state), `${where} state`).toEqual(
              normalizeExpectedState(file, s.state)
            );
          });
        });
      }
    });
  }
});
