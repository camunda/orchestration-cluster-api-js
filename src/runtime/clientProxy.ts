/**
 * Client proxy for worker_threads: allows threaded job handlers to call
 * CamundaClient methods transparently via MessagePort.
 *
 * Main thread side: installClientCallHandler(port, client)
 * Worker thread side: createClientProxy(port) → CamundaClient-shaped proxy
 */

import type { MessagePort } from 'node:worker_threads';
import type { CamundaClient } from '../gen/CamundaClient';
import { runTerminalAction, type TerminalJobCommand } from './jobActions';
import {
  errorWithJobCommandMeta,
  type JobCommandErrorMeta,
  jobCommandErrorMeta,
} from './jobCommandMeta';
import { isJobCommandOperation, type OperationOptions } from './retry';

// Wire protocol
export interface ClientCallMessage {
  type: 'client-call';
  callId: string;
  method: string;
  args: unknown[];
}

/** Sent by the main thread as soon as it has taken a client call into its ledger. */
export interface ClientCallAccepted {
  type: 'client-call-accepted';
  callId: string;
}

export interface ClientCallResult {
  type: 'client-call-result';
  callId: string;
  result?: unknown;
  error?: string;
  /** Job-command classification metadata of the failed call (see jobCommandErrorMeta). */
  errorMeta?: JobCommandErrorMeta;
}

/** Fallback UUID generator for runtimes where globalThis.crypto.randomUUID is unavailable. */
let _counter = 0;
function fallbackUUID(): string {
  // biome-ignore lint/plugin: correlation-id entropy, not cadence
  return `${Date.now().toString(36)}-${(++_counter).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  markAccepted: () => void;
}

/**
 * One reply router per port: a single 'message' listener (attached while any call is pending,
 * detached when none is) dispatches replies by callId. A per-call listener would grow the
 * port's listener list with every call that never gets a result (e.g. the port closed).
 */
interface ReplyRouter {
  pending: Map<string, PendingCall>;
  attached: boolean;
  onMessage: (reply: ClientCallResult | ClientCallAccepted) => void;
  onClose: () => void;
}

const routers = new WeakMap<MessagePort, ReplyRouter>();

function routerFor(port: MessagePort): ReplyRouter {
  const r = routers.get(port);
  if (r) return r;
  const router: ReplyRouter = {
    pending: new Map(),
    attached: false,
    onMessage: (reply) => {
      const call = router.pending.get(reply?.callId);
      if (!call) return;
      if (reply.type === 'client-call-accepted') {
        call.markAccepted();
        return;
      }
      if (reply.type !== 'client-call-result') return;
      router.pending.delete(reply.callId);
      call.markAccepted();
      detachIfIdle(port, router);
      if (reply.error !== undefined) {
        call.reject(errorWithJobCommandMeta(reply.error, reply.errorMeta));
      } else {
        call.resolve(reply.result);
      }
    },
    onClose: () => {
      // The channel is gone: no reply can arrive. Settle every pending call so nothing waits
      // forever, and release the listeners.
      const calls = [...router.pending.values()];
      router.pending.clear();
      detachIfIdle(port, router);
      for (const call of calls) {
        call.markAccepted();
        call.reject(new Error('Client channel closed before the call completed'));
      }
    },
  };
  routers.set(port, router);
  return router;
}

function detachIfIdle(port: MessagePort, router: ReplyRouter): void {
  if (router.pending.size > 0 || !router.attached) return;
  router.attached = false;
  port.off('message', router.onMessage);
  port.off('close', router.onClose);
}

/** Number of reply listeners this module holds on a port (for leak tests). */
export function clientProxyListenerCount(port: MessagePort): number {
  return routers.get(port)?.attached ? 1 : 0;
}

/**
 * Create a Proxy that looks like CamundaClient but forwards every method call
 * over a MessagePort to the main thread. Runs inside a worker thread.
 */
export function createClientProxy(port: MessagePort): CamundaClient {
  return new Proxy({} as CamundaClient, {
    get(_, method: string) {
      // Ignore symbol properties and common non-method accesses
      if (typeof method === 'symbol') return undefined;
      if (method === 'then') return undefined; // Prevent Proxy from being treated as thenable
      if (method === 'toJSON') return undefined;

      return (...args: unknown[]) => {
        const callId = globalThis.crypto?.randomUUID
          ? globalThis.crypto.randomUUID()
          : fallbackUUID();
        const msg: ClientCallMessage = { type: 'client-call', callId, method, args };
        let markAccepted!: () => void;
        const accepted = new Promise<void>((r) => {
          markAccepted = r;
        });
        const router = routerFor(port);
        const call = new Promise<unknown>((resolve, reject) => {
          router.pending.set(callId, { resolve, reject, markAccepted });
        });
        if (!router.attached) {
          router.attached = true;
          port.on('message', router.onMessage);
          port.on('close', router.onClose);
        }
        try {
          port.postMessage(msg);
        } catch (err) {
          router.pending.delete(callId);
          detachIfIdle(port, router);
          markAccepted();
          throw err;
        }
        // Observe the rejection internally: a handler may fire-and-forget a call
        // (`void client.publishMessage(...)`), and a rejection on port close must not become an
        // unhandled rejection that terminates the thread. Callers awaiting `call` still see it.
        call.catch(() => {});
        // Resolves once the main thread has received the call (not when it completes).
        Object.defineProperty(call, 'accepted', { value: accepted, enumerable: false });
        return call;
      };
    },
  });
}

/** Tracks the job commands a thread issued for its current task (main thread side). */
export interface ClientCallTracker {
  /**
   * Job-command metadata to attach when the thread is lost before reporting a result: a job
   * command that is still in flight, or that was applied / has an unknown outcome / got a
   * 404, means a follow-up failJob must not be sent. Undefined when no such command exists.
   *
   * Scoped to `jobKey`: only commands that target that job (or whose target is unknown)
   * count, so a handler's command for another job never decides this job's outcome.
   */
  lostThreadMeta(jobKey?: string): JobCommandErrorMeta | undefined;
}

/**
 * Install a message handler on a MessagePort (main thread side) that
 * receives client-call messages from a worker thread and executes them
 * on the real CamundaClient instance.
 */
/** The job a threaded handler is processing, so its awaited client calls get its context. */
export interface ClientCallJobContext {
  /** Key of the job being handled. */
  jobKey?: string;
  /** Process instance of the job being handled (matches a direct cancelProcessInstance). */
  processInstanceKey?: string;
  /** Retry options (lease deadline, worker override) for job commands targeting this job. */
  callOptions?: () => OperationOptions;
  /** Called when the handler changes this job's timeout (its activation deadline is stale). */
  onTimeoutChanged?: () => void;
  /**
   * The activation's terminal state-machine key (see runTerminalAction). When set, the
   * handler's direct terminal job commands for this job run through the same per-activation
   * ledger as its queued actions and the automatic failJob, so nothing conflicting follows.
   */
  terminalLedger?: object;
}

/** Client method of a terminal job command → its terminal-state command. */
export const TERMINAL_COMMAND: Record<string, TerminalJobCommand> = {
  completeJob: 'complete',
  failJob: 'fail',
  throwJobError: 'error',
  cancelProcessInstance: 'cancelWorkflow',
};

export function installClientCallHandler(
  port: MessagePort,
  client: CamundaClient,
  jobContext?: ClientCallJobContext
): ClientCallTracker {
  const inFlight = new Map<string, JobCommandErrorMeta>();
  // Settled outcomes retained per target job ('' = command without a job key).
  const settled = new Map<string, JobCommandErrorMeta>();
  port.on('message', async (msg: ClientCallMessage) => {
    if (msg.type !== 'client-call') return;
    const rawKey = (msg.args?.[0] as any)?.jobKey;
    const jobKey = rawKey === undefined || rawKey === null ? undefined : String(rawKey);
    const cmdMeta: JobCommandErrorMeta | undefined = isJobCommandOperation(msg.method)
      ? { operationId: msg.method, outcomeUnknown: true, ...(jobKey ? { jobKey } : {}) }
      : undefined;
    if (cmdMeta) inFlight.set(msg.callId, cmdMeta);
    // The call is now tracked here (and, below, synchronously entered into the terminal
    // ledger): the thread need not wait for its outcome before reporting the handler's.
    const ack: ClientCallAccepted = { type: 'client-call-accepted', callId: msg.callId };
    port.postMessage(ack);
    try {
      const fn = (client as any)[msg.method];
      if (typeof fn !== 'function') {
        throw new Error(`CamundaClient has no method '${msg.method}'`);
      }
      const forThisJob = jobKey !== undefined && jobKey === jobContext?.jobKey;
      let args = msg.args;
      if (forThisJob && cmdMeta && jobContext?.callOptions) {
        // Same retry context as the worker's own completion actions; explicit per-call
        // options from the handler win.
        const ctx = jobContext.callOptions() ?? {};
        const given: any = args?.[1] && typeof args[1] === 'object' ? args[1] : {};
        args = [
          args?.[0],
          {
            ...ctx,
            ...given,
            jobCommandRetry: { ...(ctx.jobCommandRetry ?? {}), ...(given.jobCommandRetry ?? {}) },
          },
          ...(args?.slice(2) ?? []),
        ];
      }
      if (
        forThisJob &&
        msg.method === 'updateJob' &&
        (msg.args?.[0] as any)?.changeset?.timeout !== undefined
      ) {
        jobContext?.onTimeoutChanged?.();
      }
      const terminal = TERMINAL_COMMAND[msg.method];
      const ledger = jobContext?.terminalLedger;
      let result: unknown;
      const rawPik = (msg.args?.[0] as any)?.processInstanceKey;
      const ownTerminal =
        terminal === 'cancelWorkflow'
          ? rawPik != null &&
            jobContext?.processInstanceKey !== undefined &&
            String(rawPik) === jobContext.processInstanceKey
          : forThisJob && !!cmdMeta;
      if (ownTerminal && terminal && ledger) {
        const callArgs = args;
        // Serialized with the activation's other terminal actions; skipped (no request,
        // resolves undefined) once an earlier one may have been applied.
        await runTerminalAction(ledger, terminal, async () => {
          result = await fn.apply(client, callArgs);
        });
      } else {
        result = await fn.apply(client, args);
      }
      // Applied: a later failJob for the same job must not follow if the thread is lost.
      if (cmdMeta) settled.set(jobKey ?? '', cmdMeta);
      const reply: ClientCallResult = { type: 'client-call-result', callId: msg.callId, result };
      port.postMessage(reply);
    } catch (err: any) {
      const errorMeta = jobCommandErrorMeta(err);
      if (cmdMeta && errorMeta) {
        // Any job-command error is settled: a lost thread must not turn it into a failJob.
        settled.set(jobKey ?? '', { ...(jobKey ? { jobKey } : {}), ...errorMeta });
      }
      const reply: ClientCallResult = {
        type: 'client-call-result',
        callId: msg.callId,
        error: err?.message || String(err),
        errorMeta,
      };
      port.postMessage(reply);
    } finally {
      inFlight.delete(msg.callId);
    }
  });
  return {
    lostThreadMeta: (target?: string) => {
      const matches = (m: JobCommandErrorMeta) =>
        target === undefined || m.jobKey === undefined || m.jobKey === target;
      for (const m of inFlight.values()) if (matches(m)) return m;
      if (target === undefined) return settled.values().next().value;
      return settled.get(target) ?? settled.get('');
    },
  };
}
