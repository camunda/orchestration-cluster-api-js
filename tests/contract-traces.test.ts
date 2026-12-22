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
import { createCamundaClient } from '../src';
import * as K from '../src/runtime/contractKernel';
import { ACK_TIMEOUT_MS, FALCON_LINK_DEFAULTS } from '../src/runtime/falcon/transport';
import { hydrateConfig } from '../src/runtime/unifiedConfiguration';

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
  'defaults.json',
  'falcon_link.json',
  'handler.json',
  'http_gate.json',
  'initiation.json',
  'lease.json',
  'poll.json',
  'retry.json',
  'rpc_gate.json',
  'settle.json',
  'slots.json',
  'transport_pool.json',
];

// Reviewed exceptions: vendored trace files with no adapter yet. Each links the issue that
// tracks porting its machine. Every vendored file is either replayed or listed here.
const EXEMPT_FILES: Record<string, string> = {};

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
            notApplied: K.isNotAppliedStatus(e.status),
            outcomeUnknown: K.isOutcomeUnknownStatus(e.status),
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

const LINK_EVENTS = new Set<string>([
  'probeOk',
  'probeRejected',
  'probeUnsupported',
  'linkLost',
  'reconnectOk',
  'reconnectFailed',
  'tick',
]);

/** The trace names the exempt route `nowhere`; this kernel calls it `none`. */
const ADA_ROUTE: Record<K.SignalRoute, string> = {
  httpGate: 'httpGate',
  caller: 'caller',
  none: 'nowhere',
};

const falconLink: Machine<K.FalconLinkState> = {
  make: (i) =>
    K.makeFalconLink({
      baseMs: i.baseMs,
      capMs: i.capMs,
      maxFailures: i.maxFailures,
      reprobeMs: i.reprobeMs,
      minUpMs: i.minUpMs,
      nowMs: i.nowMs,
    }),
  apply(s, e) {
    if (LINK_EVENTS.has(e.type)) return K.linkStep(s, e.type as K.LinkEvent, e.nowMs);
    switch (e.type) {
      case 'mapFrame': {
        const r = K.mapFrame(e.frame, e.status);
        return { state: s, output: { ...r, route: ADA_ROUTE[K.routeOf(r.class)] } };
      }
      case 'settleOnLinkLoss': {
        // A Falcon command in phase pending or sent when the link drops.
        let c = K.makeCommandSettle('falcon', 5_000);
        if (e.commandPhase === 'sent') c = K.settleStep(c, 'send').state;
        const r = K.settleOnLinkLoss(c);
        return {
          state: s,
          output: {
            phase: r.state.phase,
            transport: r.state.transport,
            releaseSlot: r.output.releaseSlot,
            countCompleted: r.output.countCompleted,
            restResendSafe: K.restResendSafe(e.kind, e.hasJobKey),
          },
        };
      }
      default:
        return unknownEvent('falconLink', e.type);
    }
  },
  project: (s) => ({
    phase: s.phase,
    supported: s.supported,
    failures: s.failures,
    backoffMs: s.backoffMs,
    waitMinMs: s.waitMinMs,
    waitMaxMs: s.waitMaxMs,
    sinceMs: s.sinceMs,
    usesFalcon: K.usesFalcon(s),
  }),
};

// ---------------------------------------------------------------------------------------
// defaults.json — Ada's SDK defaults contract (spec/defaults.json) replayed against this
// SDK's real configuration: the hydrated client config, a constructed job worker and the
// client's HTTP gate. Each case names an Ada key and an optional env override; the adapter
// maps the key onto this SDK's config schema and converts the value to Ada's spelling.
// ---------------------------------------------------------------------------------------

interface DefaultsCase {
  name: string;
  key: string;
  env: { name: string; value: string } | null;
  expect: { value?: unknown; error?: boolean };
}

/** Ada enum spellings for this SDK's lower-case config enums. */
const ADA_UNFENCED: Record<string, string> = { off: 'Off', 'within-lease': 'Within_Lease' };

const ADA_OVERFLOW: Record<string, string> = { failFast: 'Fail_Fast', block: 'Block' };

function workerConfigDefaults(): Record<string, any> {
  const client = createCamundaClient({ config: { CAMUNDA_SDK_LOG_LEVEL: 'silent' }, env: {} });
  const w: any = client.createJobWorker({
    jobType: 'defaults-contract',
    autoStart: false,
    jobHandler: (j: any) => j.complete(),
  });
  const cfg = { ...w._cfg, authCfg: { ...w._authCfg }, bp: { ...(client as any)._bp.cfg } };
  client.stopAllWorkers();
  return cfg;
}

/** Ada key → this SDK's value, read from the live configuration it would run with. */
const DEFAULT_READERS: Record<string, (env: Record<string, string>) => unknown> = {
  'worker.pollIntervalMs': () => workerConfigDefaults().pollIntervalMs,
  'worker.pollErrorBaseMs': () => workerConfigDefaults().pollBackoffMinMs,
  'worker.pollErrorCapMs': () => workerConfigDefaults().pollBackoffMaxMs,
  'jobCommandRetry.unfencedFailAndError': (env) =>
    ADA_UNFENCED[hydrateConfig({ env }).config.jobCommandRetry.unfencedFailAndError],
  'jobCommandRetry.leaseMarginMs': (env) =>
    hydrateConfig({ env }).config.jobCommandRetry.leaseMarginMs,
  'worker.commandAckTimeoutMs': () => ACK_TIMEOUT_MS,
  'worker.maxJobsActive': () => workerConfigDefaults().maxParallelJobs,
  'auth.backoffBaseMs': () => workerConfigDefaults().authCfg.minMs,
  'auth.backoffCapMs': () => workerConfigDefaults().authCfg.maxMs,
  'falcon.reconnectBaseMs': () => FALCON_LINK_DEFAULTS.baseMs,
  'falcon.reconnectCapMs': () => FALCON_LINK_DEFAULTS.capMs,
  'falcon.maxFailures': () => FALCON_LINK_DEFAULTS.maxFailures,
  'falcon.reprobeMs': () => FALCON_LINK_DEFAULTS.reprobeMs,
  'falcon.minUpMs': () => FALCON_LINK_DEFAULTS.minUpMs,
  'call.maxAttempts': (env) => hydrateConfig({ env }).config.httpRetry.maxAttempts,
  'call.retryBaseMs': (env) => hydrateConfig({ env }).config.httpRetry.baseDelayMs,
  'call.retryMaxMs': (env) => hydrateConfig({ env }).config.httpRetry.maxDelayMs,
  'call.retryUnknownOutcome': (env) => hydrateConfig({ env }).config.retryUnknownOutcome,
  'gate.floorBackoffBaseMs': () => workerConfigDefaults().bp.backoffInitialMs,
  'gate.floorBackoffCapMs': () => workerConfigDefaults().bp.backoffMaxMs,
  'initiation.retryBackpressure': (env) =>
    hydrateConfig({ env }).config.initiationRetryBackpressure,
  'initiation.maxInFlight': (env) => hydrateConfig({ env }).config.initiationLimiter.maxInFlight,
  'initiation.overflow': (env) =>
    ADA_OVERFLOW[hydrateConfig({ env }).config.initiationLimiter.overflow],
  'initiation.maxWaitMs': (env) => hydrateConfig({ env }).config.initiationLimiter.maxWaitMs,
};

// Reviewed exceptions: Ada keys this SDK has no equivalent for (yet), so no reader. Their cases run
// as `it.fails`, so a key that starts matching fails the replay until it moves to
// DEFAULT_READERS. Each links the issue that settles it.
const DEFAULTS_UNSUPPORTED_KEYS: Record<string, string> = {};

// Reviewed exceptions: Ada keys this SDK reads (they have a DEFAULT_READERS entry) but whose
// value knowingly diverges. Their cases run as `it.fails` against the real runtime value, so
// aligning the value makes the replay fail until the entry is removed here.
const DEFAULTS_VALUE_MISMATCHES: Record<string, string> = {
  'worker.maxJobsActive':
    'maxParallelJobs (default 10) is the nearest knob (https://github.com/camunda/orchestration-cluster-api-js/issues/1074)',
};

// Reviewed exceptions for single cases of a supported key: deliberate, permanent divergence.
const DEFAULTS_CASE_EXCEPTIONS: Record<string, string> = {
  'env/call.retryUnknownOutcome=maybe':
    'this SDK rejects an unrecognised boolean (CONFIG_INVALID_BOOLEAN) instead of falling back to false',
  'env/initiation.retryBackpressure=maybe':
    'this SDK rejects an unrecognised boolean (CONFIG_INVALID_BOOLEAN) instead of falling back to false',
};

function defaultsException(c: DefaultsCase): string | undefined {
  return (
    DEFAULTS_UNSUPPORTED_KEYS[c.key] ??
    DEFAULTS_VALUE_MISMATCHES[c.key] ??
    DEFAULTS_CASE_EXCEPTIONS[c.name]
  );
}

function replayDefaultsCase(c: DefaultsCase): void {
  const read = DEFAULT_READERS[c.key];
  if (!read) throw new Error(`defaults: no reader for Ada key '${c.key}'`);
  const env: Record<string, string> = c.env ? { [c.env.name]: c.env.value } : {};
  if (c.expect.error) {
    expect(() => read(env), `${c.name}: rejects`).toThrow();
    return;
  }
  expect(read(env), c.name).toEqual(c.expect.value);
}

const transportPool: Machine<K.TransportPoolState> = {
  make: (i) =>
    i.sizing === 'boundedToPool'
      ? K.makeBoundedTransportPool({
          connections: i.connections,
          streamsPerConnection: i.streamsPerConnection,
          cap: i.cap,
          overflow: i.overflow,
          maxWaitMs: i.maxWaitMs,
        })
      : K.makeTransportPool({
          cap: i.cap,
          streamsPerConnection: i.streamsPerConnection,
          overflow: i.overflow,
          maxWaitMs: i.maxWaitMs,
        }),
  apply(s, e) {
    switch (e.type) {
      case 'acquire': {
        const r = K.poolAcquire(s, e.waitedMs);
        return {
          state: r.state,
          output: { admission: r.admission, newConnection: r.newConnection },
        };
      }
      case 'release':
        return { state: K.poolRelease(s, e.onClosedConnection), output: {} };
      case 'connectionClosed':
        return { state: K.poolConnectionClosed(s, e.callsOnConnection), output: {} };
      case 'timing':
        return {
          state: s,
          output: { ...K.splitTiming(e.admittedAtMs, e.sentAtMs, e.respondedAtMs) },
        };
      case 'rejectionStep':
        return {
          state: s,
          output: {
            ...K.poolRejectionStep({
              kind: e.kind,
              attempt: e.attempt,
              nowMs: e.nowMs,
              deadlineMs: e.deadlineMs,
              baseMs: e.baseMs,
              maxDelayMs: e.maxDelayMs,
            }),
          },
        };
      default:
        return unknownEvent('transportPool', e.type);
    }
  },
  project: (s) => ({
    ...s,
    wireCapacity: K.wireCapacity(s.connections, s.streamsPerConnection),
    idleStreams: K.idleStreams(s),
  }),
};

const MACHINES: Record<string, Machine<any>> = {
  'transport_pool.json': transportPool,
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
  'falcon_link.json': falconLink,
};

function normalizeExpectedState(file: string, st: Record<string, any>): Record<string, any> {
  if (file === 'http_gate.json' && !('generation' in st)) {
    return { ...st, generationIfAbsent: 0 };
  }
  return st;
}

// Reviewed exception list: cases that fail against the current kernel for a known reason.
// Each runs as `it.fails`, so a case that starts passing fails the replay until its entry is
// removed here. Empty since the http_gate kernel adoption
// (https://github.com/camunda/orchestration-cluster-api-js/issues/1052): the whole corpus replays green.
const KNOWN_FAILURES: Record<string, Record<string, string>> = {};

describe('contract kernel — golden trace replay', () => {
  it('vendors every trace file in the pinned corpus', () => {
    const files = readdirSync(TRACE_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();
    expect(files).toEqual([...EXPECTED_FILES, ...Object.keys(EXEMPT_FILES)].sort());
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
    expect([...Object.keys(MACHINES), 'defaults.json'].sort()).toEqual(EXPECTED_FILES);
  });

  for (const file of EXPECTED_FILES) {
    if (file === 'defaults.json') continue;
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

  describe('defaults.json (defaults)', () => {
    const trace = JSON.parse(readFileSync(join(TRACE_DIR, 'defaults.json'), 'utf8')) as {
      schemaVersion: number;
      machine: string;
      cases: DefaultsCase[];
    };
    const contract = JSON.parse(
      readFileSync(join(__dirname, 'contract', 'defaults.json'), 'utf8')
    ) as { schemaVersion: number; defaults: Array<{ key: string; value: unknown }> };

    it('replays every key of the vendored defaults contract', () => {
      expect(trace.schemaVersion).toBe(1);
      expect(trace.machine).toBe('defaults');
      expect(contract.schemaVersion).toBe(1);
      const contractKeys = contract.defaults.map((d) => d.key).sort();
      expect([...new Set(trace.cases.map((c) => c.key))].sort()).toEqual(contractKeys);
      // Every key is either read from this SDK's config or a reviewed exception — never both.
      for (const key of contractKeys) {
        const supported = key in DEFAULT_READERS;
        const exempt = key in DEFAULTS_UNSUPPORTED_KEYS;
        expect(supported !== exempt, `${key}: exactly one of reader / exception`).toBe(true);
      }
      // A value mismatch must replay through a real reader, so fixing the value is detected.
      for (const key of Object.keys(DEFAULTS_VALUE_MISMATCHES)) {
        expect(key in DEFAULT_READERS, `${key}: value mismatch needs a reader`).toBe(true);
        expect(contractKeys, `stale key ${key}`).toContain(key);
      }
      for (const key of [
        ...Object.keys(DEFAULT_READERS),
        ...Object.keys(DEFAULTS_UNSUPPORTED_KEYS),
      ])
        expect(contractKeys, `stale key ${key}`).toContain(key);
      const names = new Set(trace.cases.map((c) => c.name));
      for (const name of Object.keys(DEFAULTS_CASE_EXCEPTIONS))
        expect(names.has(name), `stale case exception ${name}`).toBe(true);
    });

    it('agrees with the default value of every case in the contract', () => {
      for (const d of contract.defaults) {
        const c = trace.cases.find((x) => x.name === `default/${d.key}`);
        expect(c?.expect.value, d.key).toEqual(d.value);
      }
    });

    for (const c of trace.cases) {
      const exception = defaultsException(c);
      const run = exception ? it.fails : it;
      run(exception ? `${c.name} (reviewed exception: ${exception})` : c.name, () =>
        replayDefaultsCase(c)
      );
    }
  });
});
