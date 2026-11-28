#!/usr/bin/env tsx
/**
 * Record BackpressureManager under a pinned clock.
 *
 * Drives the same 10 scenarios as Ada spec/traces/http_gate.json and dumps
 * (event, getState()) after every call. Two corpora:
 *
 *   class-default  — initialMaxConcurrency: null  (Unlimited until first 429)
 *                    This is what the SPARK traces assumed.
 *   wired-client   — initialMaxConcurrency: 16    (what CamundaCore actually
 *                    passes for BALANCED). First 429 scales 16 → 12 with no
 *                    separate bootstrap write.
 *
 * Adapter fields (waiters, backoffMs) are recorded but must not be compared
 * to SPARK state. Time is an argument: we set `now` and never call sleep.
 *
 * Usage:
 *   tsx scripts/record-http-gate.ts                 # stdout
 *   tsx scripts/record-http-gate.ts --out FILE.json
 *
 * Parent: https://github.com/camunda/orchestration-cluster-api-ada/issues/10
 */
import { writeFileSync } from 'node:fs';
import {
  BackpressureManager,
  type BackpressureConfig,
  type HttpPermit,
} from '../src/runtime/backpressure';

type Event =
  | { type: 'observe' }
  | { type: 'acquire' }
  | { type: 'release'; acquire?: number }
  | { type: 'backpressure'; nowMs: number }
  | { type: 'healthy'; nowMs: number };

interface Scenario {
  name: string;
  observeOnly?: boolean;
  /** Override BALANCED grow (JS healthyRecoveryMultiplier). 1.3 = CONSERVATIVE. */
  healthyRecoveryMultiplier?: number;
  events: Event[];
}

interface Step {
  event: Event;
  output: Record<string, unknown>;
  state: Record<string, unknown>;
}

interface Case {
  name: string;
  initial: { observeOnly: boolean; initialMaxConcurrency: number | null };
  steps: Step[];
}

interface Corpus {
  schemaVersion: 1;
  machine: 'httpGate';
  source: 'js-BackpressureManager';
  note: string;
  initialMaxConcurrency: number | null;
  cases: Case[];
}

const BALANCED: BackpressureConfig = {
  enabled: true,
  observeOnly: false,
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
  // Adapter-only. Keep defaults so backoff-at-floor is visible in the dump
  // but never compared to SPARK.
  backoffInitialMs: 25,
  backoffMaxMs: 2000,
  backoffEscalate: 2.0,
};

function snapshot(bp: BackpressureManager): Record<string, unknown> {
  const s = bp.getState();
  return {
    unlimited: s.permitsMax === null,
    // SPARK reports 0 when unlimited; JS reports null. Normalise so a
    // mechanical diff against http_gate.json is possible.
    permitsMax: s.permitsMax === null ? 0 : s.permitsMax,
    inFlight: s.permitsCurrent,
    severity: s.severity,
    consecutive: s.consecutive,
    // Adapter-only. Present so the recording is honest; strip before SPARK compare.
    waiters: s.waiters,
    backoffMs: s.backoffMs,
    // Raw JS value (null when unlimited) — useful when the normalised
    // permitsMax=0 would hide "was this 16-capped or truly unlimited?"
    permitsMaxRaw: s.permitsMax,
  };
}

function observeOutput(bp: BackpressureManager): Record<string, unknown> {
  const s = snapshot(bp);
  return {
    unlimited: s.unlimited,
    permitsMax: s.permitsMax,
    inFlight: s.inFlight,
    severity: s.severity,
    consecutive: s.consecutive,
  };
}

function makeManager(
  clock: { now: number },
  initialMaxConcurrency: number | null,
  observeOnly: boolean,
  healthyRecoveryMultiplier?: number
): BackpressureManager {
  return new BackpressureManager({
    now: () => clock.now,
    sleep: async () => {
      throw new Error('recorder must not sleep; backoff-at-floor is adapter-only');
    },
    config: {
      ...BALANCED,
      observeOnly,
      initialMaxConcurrency: observeOnly ? null : initialMaxConcurrency,
      ...(healthyRecoveryMultiplier !== undefined
        ? { healthyRecoveryMultiplier }
        : {}),
    },
  });
}

async function apply(
  bp: BackpressureManager,
  clock: { now: number },
  event: Event,
  permits: HttpPermit[]
): Promise<{ output: Record<string, unknown> }> {
  switch (event.type) {
    case 'observe':
      return { output: observeOutput(bp) };
    case 'acquire': {
      // Kernel-shaped try-acquire. BackpressureManager.acquire() parks in
      // the waiter queue when full (adapter). SPARK Acquire_Permit returns
      // false instead. Probe getState() and only call acquire() when a
      // permit is free (or the gate is unlimited / observe-only), so a
      // refused acquire does not leave a waiter that release() would drain.
      const s = bp.getState();
      const unlimited = s.permitsMax === null;
      const room = unlimited || s.permitsCurrent < (s.permitsMax ?? 0);
      if (!room) {
        const refused: HttpPermit = { counted: false, generation: 0 };
        permits.push(refused);
        return { output: { acquired: false } };
      }
      const permit = await bp.acquire();
      permits.push(permit);
      return { output: { acquired: true } };
    }
    case 'release': {
      const idx = event.acquire ?? permits.length - 1;
      const permit = permits[idx];
      if (permit) bp.release(permit);
      return { output: {} };
    }
    case 'backpressure':
      clock.now = event.nowMs;
      bp.recordBackpressure();
      return { output: {} };
    case 'healthy':
      clock.now = event.nowMs;
      bp.recordHealthyHint();
      return { output: {} };
  }
}

// Event sequences from Ada spec/traces/http_gate.json (17 cases).
// `release.acquire` is the 0-based index of the matching acquire, matching
// SPARK Http_Release (Acquire_Index). Omitted = last acquire.
const SCENARIOS: Scenario[] = [
  {
    name: 'unlimited-acquire-is-free',
    events: [
      { type: 'observe' },
      { type: 'acquire' },
      { type: 'acquire' },
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'release', acquire: 1 },
      { type: 'observe' },
    ],
  },
  {
    name: 'first-backpressure-bootstraps-then-soft-scales',
    events: [{ type: 'observe' }, { type: 'backpressure', nowMs: 100 }, { type: 'observe' }],
  },
  {
    name: 'three-events-escalate-to-severe',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 100 },
      { type: 'backpressure', nowMs: 200 },
      { type: 'backpressure', nowMs: 300 },
      { type: 'observe' },
    ],
  },
  {
    name: 'scale-never-below-floor',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 100 },
      { type: 'backpressure', nowMs: 200 },
      { type: 'backpressure', nowMs: 300 },
      { type: 'backpressure', nowMs: 400 },
      { type: 'backpressure', nowMs: 500 },
      { type: 'backpressure', nowMs: 600 },
      { type: 'backpressure', nowMs: 700 },
      { type: 'backpressure', nowMs: 800 },
      { type: 'backpressure', nowMs: 900 },
      { type: 'backpressure', nowMs: 1000 },
      { type: 'observe' },
    ],
  },
  {
    name: 'capped-acquire-refuses-when-full',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      ...Array.from({ length: 12 }, (): Event => ({ type: 'acquire' })),
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'acquire' },
      { type: 'acquire' },
      { type: 'observe' },
    ],
  },
  {
    name: 'observe-only-never-caps',
    observeOnly: true,
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 100 },
      { type: 'backpressure', nowMs: 200 },
      { type: 'backpressure', nowMs: 300 },
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'observe' },
    ],
  },
  {
    name: 'additive-recovery-while-soft',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'backpressure', nowMs: 50 },
      { type: 'backpressure', nowMs: 100 },
      { type: 'healthy', nowMs: 3200 },
      { type: 'healthy', nowMs: 4200 },
      { type: 'healthy', nowMs: 5200 },
      { type: 'observe' },
    ],
  },
  {
    name: 'sustained-healthy-returns-to-unlimited',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'healthy', nowMs: 3000 },
      { type: 'healthy', nowMs: 20000 },
      { type: 'healthy', nowMs: 33000 },
      { type: 'observe' },
    ],
  },
  {
    name: 'backpressure-resets-healthy-timer',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'healthy', nowMs: 3000 },
      { type: 'backpressure', nowMs: 4000 },
      { type: 'healthy', nowMs: 20000 },
      { type: 'observe' },
    ],
  },
  {
    name: 'release-never-underflows',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'release', acquire: 0 },
      { type: 'observe' },
    ],
  },
  {
    name: 'unlimited-permit-released-after-cap-is-noop',
    events: [
      { type: 'observe' },
      { type: 'acquire' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'observe' },
    ],
  },
  {
    name: 'stale-generation-release-is-noop',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'acquire' },
      { type: 'healthy', nowMs: 3000 },
      { type: 'healthy', nowMs: 33000 },
      { type: 'backpressure', nowMs: 34000 },
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'observe' },
      { type: 'release', acquire: 1 },
      { type: 'observe' },
    ],
  },
  {
    name: 'cap-reduction-preserves-occupancy',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      ...Array.from({ length: 12 }, (): Event => ({ type: 'acquire' })),
      { type: 'backpressure', nowMs: 100 },
      { type: 'release', acquire: 0 },
      { type: 'acquire' },
      { type: 'observe' },
    ],
  },
  {
    name: 'long-running-clock',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 5_000_000_000 },
      { type: 'healthy', nowMs: 5_000_003_000 },
      { type: 'healthy', nowMs: 5_000_033_000 },
      { type: 'observe' },
    ],
  },
  {
    name: 'double-release-keeps-overlapping-permit',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'acquire' },
      { type: 'acquire' },
      { type: 'release', acquire: 0 },
      { type: 'release', acquire: 0 },
      { type: 'observe' },
      { type: 'release', acquire: 1 },
      { type: 'observe' },
    ],
  },
  {
    name: 'healthy-every-second-through-unlimited',
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      ...Array.from({ length: 31 }, (_, i): Event => ({
        type: 'healthy',
        nowMs: 3000 + i * 1000,
      })),
      { type: 'observe' },
    ],
  },
  {
    name: 'conservative-recovery-13-10',
    healthyRecoveryMultiplier: 1.3,
    events: [
      { type: 'observe' },
      { type: 'backpressure', nowMs: 0 },
      { type: 'healthy', nowMs: 3000 },
      { type: 'healthy', nowMs: 4000 },
      { type: 'healthy', nowMs: 5000 },
      { type: 'healthy', nowMs: 6000 },
      { type: 'healthy', nowMs: 7000 },
      { type: 'healthy', nowMs: 8000 },
      { type: 'observe' },
    ],
  },
];

async function recordCorpus(
  initialMaxConcurrency: number | null,
  note: string
): Promise<Corpus> {
  const cases: Case[] = [];
  for (const sc of SCENARIOS) {
    const clock = { now: 0 };
    const observeOnly = !!sc.observeOnly;
    const bp = makeManager(
      clock,
      initialMaxConcurrency,
      observeOnly,
      sc.healthyRecoveryMultiplier
    );
    const steps: Step[] = [];
    const permits: HttpPermit[] = [];
    for (const event of sc.events) {
      const { output } = await apply(bp, clock, event, permits);
      steps.push({ event, output, state: snapshot(bp) });
    }
    cases.push({
      name: sc.name,
      initial: { observeOnly, initialMaxConcurrency: observeOnly ? null : initialMaxConcurrency },
      steps,
    });
  }
  return {
    schemaVersion: 1,
    machine: 'httpGate',
    source: 'js-BackpressureManager',
    note,
    initialMaxConcurrency,
    cases,
  };
}

async function main() {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;

  const classDefault = await recordCorpus(
    null,
    'BackpressureManager class default (initialMaxConcurrency=null). SPARK http_gate.json assumed this: Unlimited until first 429, then bootstrap 16 and soft-scale.'
  );
  const wiredClient = await recordCorpus(
    16,
    'What CamundaCore wires for BALANCED: initialMaxConcurrency=16. Not Unlimited at t=0; first 429 scales 16→12 with no separate bootstrap write.'
  );

  const payload = {
    schemaVersion: 1,
    recordedFrom: 'src/runtime/backpressure.ts BackpressureManager',
    recordedAt: 'deterministic',
    issue: 'https://github.com/camunda/orchestration-cluster-api-ada/issues/10',
    corpora: {
      'class-default': classDefault,
      'wired-client': wiredClient,
    },
  };

  const json = JSON.stringify(payload, null, 2) + '\n';
  if (outPath) {
    writeFileSync(outPath, json);
    process.stderr.write(`wrote ${outPath}\n`);
  } else {
    process.stdout.write(json);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
