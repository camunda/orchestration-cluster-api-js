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
  'backpressure.json',
  'handler.json',
  'http_gate.json',
  'lease.json',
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
  'windowBackpressure',
  'windowHealthy',
  'lastOutcomeMs',
  'hasLastOutcome',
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
        return { state: s, output: K.gateFloorBackoff(s) };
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

const MACHINES: Record<string, Machine<any>> = {
  'slots.json': slots,
  'backpressure.json': backpressure,
  'rpc_gate.json': rpcGate,
  'lease.json': lease,
  'retry.json': retry,
  'http_gate.json': httpGate,
  'handler.json': handler,
  'settle.json': settle,
};

function normalizeExpectedState(file: string, st: Record<string, any>): Record<string, any> {
  if (file === 'http_gate.json' && !('generation' in st)) {
    return { ...st, generationIfAbsent: 0 };
  }
  return st;
}

describe('contract kernel — golden trace replay', () => {
  it('vendors every trace file in the pinned corpus', () => {
    const files = readdirSync(TRACE_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();
    expect(files).toEqual(EXPECTED_FILES);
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
        it(c.name, () => {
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
