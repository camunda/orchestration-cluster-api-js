import type { CamundaClient } from '../gen/CamundaClient';
import type { ActivateJobsResponses, JobResult, ThrowJobErrorData } from '../gen/types.gen';
import type { HandlerClock } from './clock';
import {
  type CommandSettle,
  countsAsCompleted,
  decideHandler,
  expireLease,
  failRetries,
  type LeaseStatus,
  makeCommandSettle,
  mayRetry,
  maySend,
  maySettle,
  type RpcKind,
  type SettleEvent,
  type SettleKind,
  type SettleOutput,
  type SettleTransport,
  settle as settleLease,
  settleStep,
} from './contractKernel';
import type { JobCompletionOptions, JobFailureOptions } from './jobFailure';
import { JOB_LEASE_HANDLE, leaseHandleOf } from './jobLeaseRegistry';
import { JobActionReceipt } from './jobWorker';
import {
  JOB_COMMAND_NO_ACK_PROBE,
  type JobCommandRetryConfig,
  type OperationOptions,
} from './retry';
import { isProvablyUnsent } from './sendTracking';

/**
 * Key under which a job worker attaches its per-worker `jobCommandRetry` option to an
 * activated job, so the job's own action methods apply it.
 * @internal
 */
export const JOB_COMMAND_RETRY_OVERRIDE: unique symbol = Symbol.for(
  '@camunda8/orchestration-cluster-api/jobCommandRetry'
);

/**
 * Per-call options for a job command on an activated job: the job's lease `deadline`
 * (for `within-lease` retries) and the worker's `jobCommandRetry` override, if any.
 * @internal
 */
export function jobCommandCallOptions(
  job: {
    deadline?: unknown;
    [JOB_COMMAND_RETRY_OVERRIDE]?: Partial<JobCommandRetryConfig>;
  },
  override?: Partial<JobCommandRetryConfig>
): OperationOptions {
  // The activation handle (registered at receipt on the client's job-lease registry) carries
  // the deadline and decides, live, whether an unfenced fail/error may still be retried: a
  // timeout change or a newer activation anywhere on the client closes it.
  const handle = leaseHandleOf(job);
  return {
    jobCommandRetry: {
      ...(job?.[JOB_COMMAND_RETRY_OVERRIDE] ?? {}),
      ...(override ?? {}),
      ...(handle ? { [JOB_LEASE_HANDLE]: handle } : {}),
      // A resolved send that got no successful ack (retry answered 404/409) is not confirmed.
      [JOB_COMMAND_NO_ACK_PROBE]: () => {
        if (job && typeof job === 'object') noAckJobs.add(job);
      },
    } as OperationOptions['jobCommandRetry'],
  };
}

type ActivatedJobResult = ActivateJobsResponses[200]['jobs'][number];
type JobErrorRequest = ThrowJobErrorData['body'];

/** Convenience action methods spliced onto an activated job. */
export interface EnrichedActivatedJobActions {
  /**
   * Complete the job. `options` carries the remaining `JobCompletionRequest` fields, such
   * as `businessId`.
   */
  complete(
    variables?: { [k: string]: any },
    result?: JobResult,
    options?: JobCompletionOptions
  ): Promise<JobActionReceipt>;
  fail(body: any): Promise<JobActionReceipt>;
  error(error: JobErrorRequest): Promise<JobActionReceipt>;
  cancelWorkflow(): Promise<JobActionReceipt>;
  ignore(): Promise<JobActionReceipt>;
  /**
   * Extend the timeout for the job by setting a new timeout
   */
  modifyJobTimeout: ({ newTimeoutMs }: { newTimeoutMs: number }) => Promise<void>;
  modifyRetries: ({ retries }: { retries: number }) => Promise<void>;
  log: ReturnType<CamundaClient['logger']>;
  /**
   * The clock this worker's client resolves time through. Reading and waiting through it
   * means a test that pins the client's clock also drives the handler.
   */
  clock: HandlerClock;
  /** Set true once any acknowledgement method is invoked. */
  acknowledged?: boolean;
}

/**
 * Enriched job type with convenience methods.
 *
 * A back-compatible **interface** so downstream consumers can declaration-merge
 * or `extends` it exactly as they could before the dependent-presence typing
 * work landed (restoring the pre-#513 public surface — turning it into a generic
 * type alias was a breaking change for those consumers). It resolves to the base
 * `ActivatedJobResult` shape plus the action methods.
 *
 * The marker-driven dependent-presence projections (see
 * `hooks/post/710-derive-present-when.ts`) narrow individual response properties
 * via the generic {@link EnrichedActivatedJobOf} companion instead of
 * re-parameterising this interface — an interface cannot intersect an arbitrary
 * type parameter, and keeping this name non-generic preserves back-compat.
 */
export interface EnrichedActivatedJob extends EnrichedActivatedJobActions {}
export interface EnrichedActivatedJob extends ActivatedJobResult {}

/**
 * Generic projection of an enriched job over its underlying activated-job shape
 * `J`, used by the marker-driven dependent-presence overloads to narrow
 * individual response properties — e.g. `jobLeaseToken` becomes non-null when a job
 * was activated with `withLease: true`, or an optional nullable field
 * (`{ jobLeaseToken?: null }`) when it was not. The absent projection re-types the
 * property as optional-and-null rather than removing it, so it is not assignable
 * to the base non-nullable narrowing; `J` is therefore left unconstrained rather
 * than bounded by `ActivatedJobResult`.
 *
 * The overlay is `Omit<EnrichedActivatedJob, keyof ActivatedJobResult>` — the
 * non-base portion of {@link EnrichedActivatedJob} — rather than
 * `EnrichedActivatedJobActions` directly. This preserves the declaration-merge
 * compatibility promise for *narrowed* jobs too: any field a consumer merges onto
 * the public `EnrichedActivatedJob` interface (e.g. `interface EnrichedActivatedJob
 * { myFlag: boolean }`) is carried onto `activateJobs({ withLease: true })` results
 * as well, instead of silently disappearing from the narrowed overload while
 * remaining on the base one. Defaults to the base `ActivatedJobResult`, so
 * `EnrichedActivatedJobOf` with no argument equals {@link EnrichedActivatedJob}.
 */
export type EnrichedActivatedJobOf<J = ActivatedJobResult> = J &
  Omit<EnrichedActivatedJob, keyof ActivatedJobResult>;

export interface JobFailureConfiguration {
  errorMessage: string;
  /**
   * If not specified, the library will decrement the "current remaining retries" count by one
   */
  retries?: number;
  /**
   * Optional backoff for subsequent retries, in milliseconds. If not specified, it is zero.
   */
  retryBackOff?: number;
  /**
   * Optional variable update for the job
   */
  variables?: { [key: string]: any };
}

/** The activation's retries as the kernel takes them (absent counts as the last one). */
function jobRetriesOf(raw: { retries?: unknown }): number {
  return typeof raw.retries === 'number' && Number.isFinite(raw.retries) ? raw.retries : 0;
}

/** Retries a failure asks for; -1 (the kernel's "not asked") when it names none. */
function askedRetriesOf(retries: unknown): number {
  return typeof retries === 'number' && Number.isFinite(retries) ? retries : -1;
}

/**
 * A handler's own `fail` with the retry count filled in by the kernel: the count it asked
 * for, else the activation's retries minus one. A count that is not a whole number ≥ 0 is
 * left as it is, so request validation (or the broker) rejects it rather than the SDK
 * quietly sending another one.
 * @internal
 */
export function withFailRetries<T extends { retries?: unknown }>(
  body: T,
  raw: { retries?: unknown }
): T {
  const asked = body?.retries;
  if (asked !== undefined && !(Number.isSafeInteger(asked) && (asked as number) >= 0)) return body;
  return { ...body, retries: failRetries(askedRetriesOf(body?.retries), jobRetriesOf(raw)) };
}

/**
 * The automatic failJob body after a handler error: the error's failure options, if any,
 * with the kernel's default (`retries - 1`) when it sets no `retries`. Only `jobKey` and
 * `jobLeaseToken` (the runtime's own fields) are injected.
 * @internal
 */
export function autoFailBody(
  raw: { jobKey: any; retries?: unknown; jobLeaseToken?: any },
  errorMessage: string,
  options?: JobFailureOptions
) {
  const decision = decideHandler({
    // Failure options carried by the error are the handler's own fail settlement.
    outcome: options ? 'returned' : 'raised',
    kind: 'fail',
    jobRetries: jobRetriesOf(raw),
    askedRetries: askedRetriesOf(options?.retries),
  });
  return {
    ...(options ?? {}),
    jobKey: raw.jobKey,
    errorMessage,
    retries: decision.retries,
    // Fence the failure against a superseded activation when leased.
    ...(raw.jobLeaseToken != null ? { jobLeaseToken: raw.jobLeaseToken } : {}),
  };
}

/** A terminal job action sent for an activation (by the handler or automatically). */
export type TerminalJobCommand = 'complete' | 'fail' | 'error' | 'cancelWorkflow';

/**
 * State of an activation's terminal commands:
 *
 * - `idle` — no terminal command reached (or is on its way to) the broker.
 * - `terminal-sent` — a command was sent (or is in flight) but was definitively rejected
 *   (an HTTP error response such as `400`): the handler may still send another one, but
 *   the worker sends no automatic failJob.
 * - `settled` — a command may have been applied (succeeded, outcome unknown, or the job is
 *   gone). Nothing follows it: every later terminal command is skipped.
 */
export type TerminalState = 'idle' | 'terminal-sent' | 'settled';

/**
 * Per-activation terminal state machine. Terminal actions (complete / fail / throwError /
 * cancelWorkflow, and the worker's automatic failJob) are serialized per activation: each
 * waits for the previous one to settle and decides in its own turn, from the state the
 * earlier ones left. `attempts` records every command that may have reached the broker; an
 * attempt is removed only when it provably never left the client.
 */
interface TerminalLedger {
  /**
   * The kernel lease of this activation: `settled` once a command is confirmed, `lost` once
   * one may have been applied or the job is gone. Only a `held` lease takes a command.
   */
  lease: LeaseStatus;
  attempts: Array<{ command: TerminalJobCommand }>;
  /** Settles when every terminal action issued so far has settled. Never rejects. */
  tail: Promise<void>;
}

const terminalLedgers = new WeakMap<object, TerminalLedger>();

function ledgerOf(job: object): TerminalLedger {
  let l = terminalLedgers.get(job);
  if (!l) {
    l = { lease: 'held', attempts: [], tail: Promise.resolve() };
    terminalLedgers.set(job, l);
  }
  return l;
}

/** The activation's terminal state (`idle` when nothing was issued). */
export function terminalState(job: object): TerminalState {
  const l = terminalLedgers.get(job);
  if (!l) return 'idle';
  if (!maySettle(l.lease)) return 'settled';
  return l.attempts.length > 0 ? 'terminal-sent' : 'idle';
}

/** The terminal command already sent for this activation, if any (outcome known or not). */
export function terminalCommandSent(job: object): TerminalJobCommand | undefined {
  return terminalLedgers.get(job)?.attempts[0]?.command;
}

/**
 * True once the handler (or the worker) issued any terminal action for this activation,
 * whether or not it has been sent or settled yet. Synchronous: the ledger is created when
 * the action is issued, before it is queued.
 */
export function terminalActionIssued(job: object): boolean {
  return terminalLedgers.has(job);
}

/**
 * Resolves once every terminal action issued for this activation so far has settled.
 * `onStable` runs synchronously in the same turn the drain observes a stable tail, before
 * any continuation can queue another action — use it to finalize state (e.g. abandon the
 * settle tracker) without a gap in which a follow-up command could start unobserved.
 */
export async function terminalActionsSettled(job: object, onStable?: () => void): Promise<void> {
  // Drain: an action queued while an earlier one was in flight extends the tail, so wait
  // until the tail stops changing — otherwise callers could finish before a later send.
  for (;;) {
    const tail = terminalLedgers.get(job)?.tail;
    if (!tail) {
      onStable?.();
      return;
    }
    await tail.catch(() => {});
    if (terminalLedgers.get(job)?.tail === tail) {
      onStable?.();
      return;
    }
  }
}

/**
 * Worker-side settle tracker: one contract-kernel `Command_Settle` per activation. The
 * worker frees the job's slot and counts a completion only on the kernel's outputs
 * (`releaseSlot` / `countCompleted`), each of which fires at most once.
 */
interface SettleTracker {
  cmd: CommandSettle;
  onOutput: (out: SettleOutput, command: TerminalJobCommand | undefined) => void;
}

const settleTrackers = new WeakMap<object, SettleTracker>();

/** Activations whose current send resolved without a successful acknowledgement. */
const noAckJobs = new WeakSet<object>();

/** Track this activation's job-command settle lifecycle through the contract kernel. */
export function trackCommandSettle(
  job: object,
  transport: SettleTransport,
  onOutput: SettleTracker['onOutput']
): void {
  settleTrackers.set(job, { cmd: makeCommandSettle(transport), onOutput });
}

/** The job-command RPC a terminal action sends (`cancelWorkflow` is not a job command). */
const RPC_OF: Partial<Record<TerminalJobCommand, RpcKind & SettleKind>> = {
  complete: 'complete',
  fail: 'fail',
  error: 'throw',
};

const commandAdmission = new WeakMap<object, (rpc: RpcKind) => boolean>();

/**
 * Admit this activation's job commands through its worker's kernel RPC gate (`admitsRpc`),
 * the one that admits the worker's activations.
 */
export function bindCommandAdmission(job: object, admits: (rpc: RpcKind) => boolean): void {
  commandAdmission.set(job, admits);
}

/** The activation's settle machine; an activation no worker tracks gets its own. */
function trackerOf(job: object): SettleTracker {
  let t = settleTrackers.get(job);
  if (!t) {
    t = { cmd: makeCommandSettle('rest'), onOutput: () => {} };
    settleTrackers.set(job, t);
  }
  return t;
}

function feedSettle(job: object, event: SettleEvent, command?: TerminalJobCommand): void {
  const t = settleTrackers.get(job);
  if (!t) return;
  const r = settleStep(t.cmd, event);
  t.cmd = r.state;
  if (!r.output.ignored) t.onOutput(r.output, command);
}

/**
 * The activation is done with job commands (the handler ended and every command it issued
 * settled). A command still pending (none sent, or every attempt proven not applied) is
 * abandoned, which releases the slot. A no-op once the command reached a final phase.
 */
export function finishCommandSettle(job: object): void {
  feedSettle(job, 'abandon');
}

/** Current kernel settle state for this activation (undefined before it is tracked). */
export function commandSettleOf(job: object): CommandSettle | undefined {
  return settleTrackers.get(job)?.cmd;
}

/** Map a failed job-command attempt to its settle event. */
function settleEventForError(e: unknown): SettleEvent {
  const err = e && typeof e === 'object' ? (e as any) : undefined;
  if (err?.status === 404) return 'ackRejected'; // the job is gone: final, not a completion
  if (mayHaveApplied(e)) return 'errorAfterSend'; // outcome unknown: never resend
  return 'ackNotApplied'; // proven not applied (unsent, or rejected with a response)
}

/** True when a failed terminal action may have been applied, so no later one may follow. */
function mayHaveApplied(e: unknown): boolean {
  const err = e && typeof e === 'object' ? (e as any) : undefined;
  if (err?.status === 404) return true; // the job is gone: nothing left to act on
  if (err?.outcomeUnknown === true) return true;
  // A 5xx other than 503 (e.g. a 504 gateway timeout surfacing after generic retries) does
  // not prove the command was rejected: it may still be processing, so nothing may follow.
  if (typeof err?.status === 'number' && err.status >= 500 && err.status !== 503) return true;
  if (typeof err?.status === 'number') return false; // definitively rejected
  return !isProvablyUnsent(e);
}

/**
 * Run a terminal action for this activation, serialized behind any earlier one. In its
 * turn it is skipped (`'skipped'`, `send` not called) when the activation is `settled`,
 * or — for the worker's `automatic` failJob — when any command was already sent
 * (`terminal-sent`). Otherwise it is recorded and sent, and the state advances by its
 * outcome. The decision is made in the action's own turn, so it holds however the
 * handler's commands and the automatic one interleave.
 */
export function runTerminalAction(
  job: object,
  command: TerminalJobCommand,
  send: () => Promise<unknown>,
  opts: { automatic?: boolean } = {}
): Promise<'sent' | 'skipped'> {
  const ledger = ledgerOf(job);
  const run = ledger.tail.then(async (): Promise<'sent' | 'skipped'> => {
    const rpc = RPC_OF[command];
    // The worker's automatic failJob follows no command at all; a handler's own command may
    // follow one that was definitively rejected (the lease is still held).
    const held = maySettle(ledger.lease);
    const decision = decideHandler({
      outcome: opts.automatic ? 'raised' : 'returned',
      kind: rpc ?? 'complete',
      ledgerTerminal: opts.automatic ? terminalState(job) !== 'idle' : !held,
    });
    if (decision.command === 'none') return 'skipped';
    // A final settle phase (e.g. abandoned once the handler ended and its slot was released)
    // takes no further command. After an attempt, only one proven not applied may be followed.
    const { cmd } = trackerOf(job);
    if (!(cmd.attempted ? mayRetry(cmd) : maySend(cmd))) return 'skipped';
    if (rpc && !(commandAdmission.get(job)?.(rpc) ?? true)) return 'skipped';
    const attempt = { command };
    ledger.attempts.push(attempt);
    feedSettle(job, 'send', command);
    noAckJobs.delete(job);
    try {
      await send();
    } catch (e) {
      feedSettle(job, settleEventForError(e), command);
      if (mayHaveApplied(e)) ledger.lease = expireLease(ledger.lease);
      else if (isProvablyUnsent(e)) {
        const i = ledger.attempts.indexOf(attempt);
        if (i >= 0) ledger.attempts.splice(i, 1);
      }
      throw e;
    }
    // A retry answered 404 (job gone) or 409 (superseded) resolves without an ack: final,
    // but not a confirmed completion.
    const noAck = noAckJobs.has(job);
    noAckJobs.delete(job);
    feedSettle(job, noAck ? 'ackRejected' : 'ackOk', command);
    // Only a confirmed command settles the lease; one answered without an ack lost it.
    ledger.lease = countsAsCompleted(trackerOf(job).cmd)
      ? settleLease(ledger.lease, rpc ?? 'complete').state
      : expireLease(ledger.lease);
    return 'sent';
  });
  ledger.tail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Copy and freeze a terminal command's request when it is issued, so mutating the caller's
 * payload while the command is queued behind earlier ones cannot change what is sent.
 * A payload that cannot be cloned is sent as a shallow frozen copy (the send rejects it).
 * `pinned` fields (the job identity) are re-applied after normalization.
 */
function snapshotRequest<T extends object>(req: T, pinned?: Partial<T>): T {
  const toJson = (v: unknown) =>
    JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  let copy: T;
  let wire: string | undefined;
  try {
    wire = toJson(req);
  } catch {
    return Object.freeze({ ...req });
  }
  try {
    copy = structuredClone(req);
    // Cloning drops prototypes (a class's toJSON): keep what would have been sent.
    if (toJson(copy) !== wire) copy = JSON.parse(wire as string);
  } catch {
    // structuredClone rejects functions etc.; the wire form is still a deep copy.
    copy = wire === undefined ? ({ ...req } as T) : JSON.parse(wire);
  }
  const seen = new Set<unknown>();
  const freeze = (v: unknown) => {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    // Object.freeze throws on a non-empty typed array; the clone is already private.
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return;
    seen.add(v);
    for (const k of Object.keys(v)) freeze((v as any)[k]);
    Object.freeze(v);
  };
  // A caller's own toJSON may omit fields the helper injected (the job identity): restore them.
  if (pinned) Object.assign(copy, pinned);
  freeze(copy);
  return copy;
}

/** Create an enriched job object with action methods (no worker bookkeeping). */
export function enrichActivatedJob(
  raw: ActivatedJobResult,
  client: CamundaClient,
  log: ReturnType<CamundaClient['logger']>,
  clock: HandlerClock = client.clock
): EnrichedActivatedJob {
  // Snapshot the activation identity once: commands queued behind earlier ones must still
  // target this job, whatever happens to `raw` meanwhile.
  const id = Object.freeze({
    jobKey: raw.jobKey,
    processInstanceKey: raw.processInstanceKey,
    jobLeaseToken: raw.jobLeaseToken,
    retries: raw.retries,
  });
  let acknowledged = false;
  const ack = () => {
    if (!acknowledged) {
      acknowledged = true;
      job.acknowledged = true;
    }
  };
  // Narrowed rather than passed by reference: the type omits `deadline`, and handing over
  // the client clock would still expose it to JS callers and to anyone reaching past the type.
  const job: Partial<EnrichedActivatedJob> = {
    ...raw,
    log,
    clock: { now: () => clock.now(), sleep: (ms, signal) => clock.sleep(ms, signal) },
  };
  const pinnedIdentity = (): any => ({
    jobKey: id.jobKey,
    ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
  });
  job.complete = async (
    variables: { [k: string]: any } = {},
    result?: JobResult,
    options?: JobCompletionOptions
  ): Promise<JobActionReceipt> => {
    try {
      const request = snapshotRequest(
        {
          ...(options ?? {}),
          variables,
          jobKey: id.jobKey,
          ...(result !== undefined && { result }),
          ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
        },
        pinnedIdentity()
      );
      await runTerminalAction(job, 'complete', () =>
        client.completeJob(request, jobCommandCallOptions(job))
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.fail = async (reason: JobFailureConfiguration): Promise<JobActionReceipt> => {
    try {
      const request = snapshotRequest(
        {
          ...withFailRetries(reason, id),
          jobKey: id.jobKey,
          ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
        },
        pinnedIdentity()
      );
      await runTerminalAction(job, 'fail', () =>
        client.failJob(request, jobCommandCallOptions(job))
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.error = async (error: JobErrorRequest): Promise<JobActionReceipt> => {
    try {
      const request = snapshotRequest(
        {
          ...error,
          jobKey: id.jobKey,
          ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
        },
        pinnedIdentity()
      );
      await runTerminalAction(job, 'error', () =>
        client.throwJobError(request, jobCommandCallOptions(job))
      );
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.cancelWorkflow = async (): Promise<JobActionReceipt> => {
    try {
      // Serialized with the job's terminal commands: never sent once a command may have
      // been applied (e.g. a fail still in flight), so it cannot replace the intended one.
      const request = snapshotRequest({ processInstanceKey: id.processInstanceKey });
      await runTerminalAction(job, 'cancelWorkflow', () => client.cancelProcessInstance(request));
    } finally {
      ack();
    }
    return JobActionReceipt;
  };
  job.ignore = async (): Promise<JobActionReceipt> => {
    ack();
    return JobActionReceipt;
  };
  job.modifyJobTimeout = ({ newTimeoutMs }: { newTimeoutMs: number }) => {
    // The client's updateJob wrapper invalidates every activation of this key on the
    // client's job-lease registry before the request is sent.
    return client.updateJob({
      changeset: { timeout: newTimeoutMs },
      jobKey: id.jobKey,
      ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
    });
  };
  job.modifyRetries = ({ retries }: { retries: number }) =>
    client.updateJob({
      changeset: { retries },
      jobKey: id.jobKey,
      ...(id.jobLeaseToken != null ? { jobLeaseToken: id.jobLeaseToken } : {}),
    });
  return job as EnrichedActivatedJob;
}
