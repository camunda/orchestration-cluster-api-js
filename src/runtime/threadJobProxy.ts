/**
 * Build a job object with action methods that proxy through the client, used by
 * the threaded worker entry point (`threadWorkerEntry.ts`).
 *
 * Kept in its own module — separate from the worker-thread bootstrap, which
 * throws on import outside a `worker_threads` Worker — so the proxy's behaviour
 * (in particular that EVERY job action forwards the activation `jobLeaseToken` back
 * to the main-thread client) is unit-testable directly, without spinning up a
 * real worker thread.
 *
 * The job data is plain serialized data from the main thread. Completion actions
 * (complete/fail/error/cancelWorkflow) are captured as intent on
 * `job._completionAction` and executed by the main thread; the non-completion
 * actions (modifyJobTimeout/modifyRetries) proxy straight through the client.
 */
import type { JobResult as ApiJobResult } from '../gen/types.gen';

// Inline the JobActionReceipt constant to avoid importing the full SDK dependency
// chain (jobWorker.ts → ../gen/CamundaClient → entire SDK) into the worker thread.
const JobActionReceipt = 'JOB_ACTION_RECEIPT' as const;

/**
 * True when a job command's arguments can reach the main thread and be serialized there:
 * they must survive structured cloning (postMessage) and the SDK's JSON body serializer,
 * which turns BigInt into a string (see `jsonBodySerializer`). A command that fails either
 * is provably never sent.
 */
export function isSendable(action: { args: unknown[] }): boolean {
  try {
    JSON.stringify(action.args, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    if (typeof structuredClone === 'function') structuredClone(action.args);
    return true;
  } catch {
    return false;
  }
}

const isTerminal = (a: any): boolean =>
  !!a &&
  (a.method === 'completeJob' ||
    a.method === 'failJob' ||
    a.method === 'throwJobError' ||
    a.method === 'cancelProcessInstance');

export function createJobProxy(jobData: Record<string, unknown>, client: any): any {
  const acknowledged = { value: false };
  const ack = () => {
    acknowledged.value = true;
    job.acknowledged = true;
  };

  const job: any = { ...jobData };

  /**
   * Make `pending` the activation's terminal command. Only a sendable command can win:
   * one that provably cannot be sent (circular, uncloneable payload) is kept as the
   * completion action — so the entry point still reports it and fails the job — but does
   * not shadow a later valid complete/fail/error.
   */
  let pending: { method: string; args: unknown[] } | undefined;
  const recordTerminal = () => {
    const action = pending!;
    pending = undefined;
    if (isSendable(action)) {
      job._completionAction = action;
      job._terminalAction = action;
    } else if (!isTerminal(job._completionAction)) {
      job._completionAction = action;
    }
  };

  /**
   * Completion actions (complete/fail/error/cancelWorkflow) are stored as intent
   * rather than proxied through the MessagePort. The thread returns immediately,
   * and the main thread executes the API call asynchronously. This keeps threads
   * free for CPU work instead of blocking on I/O round-trips.
   */

  job.complete = async (variables: Record<string, unknown> = {}, result?: ApiJobResult) => {
    ack();
    // First terminal command wins: the ledger records one per activation.
    if (isTerminal(job._terminalAction)) return JobActionReceipt;
    pending = {
      method: 'completeJob',
      args: [
        {
          variables,
          jobKey: jobData.jobKey,
          ...(result !== undefined && { result }),
          ...(jobData.jobLeaseToken != null ? { jobLeaseToken: jobData.jobLeaseToken } : {}),
        },
      ],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.fail = async (reason: any) => {
    ack();
    // First terminal command wins: the ledger records one per activation.
    if (isTerminal(job._terminalAction)) return JobActionReceipt;
    pending = {
      method: 'failJob',
      args: [
        {
          ...reason,
          jobKey: jobData.jobKey,
          ...(jobData.jobLeaseToken != null ? { jobLeaseToken: jobData.jobLeaseToken } : {}),
        },
      ],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.error = async (error: any) => {
    ack();
    // First terminal command wins: the ledger records one per activation.
    if (isTerminal(job._terminalAction)) return JobActionReceipt;
    pending = {
      method: 'throwJobError',
      args: [
        {
          ...error,
          jobKey: jobData.jobKey,
          ...(jobData.jobLeaseToken != null ? { jobLeaseToken: jobData.jobLeaseToken } : {}),
        },
      ],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.cancelWorkflow = async () => {
    ack();
    // Serialized with the terminal commands: first one wins, so a cancellation never
    // replaces an earlier complete/fail/error (and a later one never replaces it).
    if (isTerminal(job._terminalAction)) return JobActionReceipt;
    pending = {
      method: 'cancelProcessInstance',
      args: [{ processInstanceKey: jobData.processInstanceKey }],
    };
    recordTerminal();
    return JobActionReceipt;
  };

  job.ignore = async () => {
    ack();
    return JobActionReceipt;
  };

  // Non-completion actions still proxy through the client (rare, need response)
  job.modifyJobTimeout = ({ newTimeoutMs }: { newTimeoutMs: number }) =>
    client.updateJob({
      changeset: { timeout: newTimeoutMs },
      jobKey: jobData.jobKey,
      ...(jobData.jobLeaseToken != null ? { jobLeaseToken: jobData.jobLeaseToken } : {}),
    });

  job.modifyRetries = ({ retries }: { retries: number }) =>
    client.updateJob({
      changeset: { retries },
      jobKey: jobData.jobKey,
      ...(jobData.jobLeaseToken != null ? { jobLeaseToken: jobData.jobLeaseToken } : {}),
    });

  return job;
}
