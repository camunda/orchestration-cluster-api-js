/**
 * Client proxy for worker_threads: allows threaded job handlers to call
 * CamundaClient methods transparently via MessagePort.
 *
 * Main thread side: installClientCallHandler(port, client)
 * Worker thread side: createClientProxy(port) → CamundaClient-shaped proxy
 */

import type { MessagePort } from 'node:worker_threads';
import type { CamundaClient } from '../gen/CamundaClient';
import {
  errorWithJobCommandMeta,
  type JobCommandErrorMeta,
  jobCommandErrorMeta,
} from './jobCommandMeta';
import { isJobCommandOperation } from './retry';

// Wire protocol
export interface ClientCallMessage {
  type: 'client-call';
  callId: string;
  method: string;
  args: unknown[];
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
        port.postMessage(msg);
        return new Promise<unknown>((resolve, reject) => {
          const handler = (reply: ClientCallResult) => {
            if (reply.type !== 'client-call-result' || reply.callId !== callId) return;
            port.off('message', handler);
            if (reply.error !== undefined) {
              reject(errorWithJobCommandMeta(reply.error, reply.errorMeta));
            } else {
              resolve(reply.result);
            }
          };
          port.on('message', handler);
        });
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
export function installClientCallHandler(
  port: MessagePort,
  client: CamundaClient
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
    try {
      const fn = (client as any)[msg.method];
      if (typeof fn !== 'function') {
        throw new Error(`CamundaClient has no method '${msg.method}'`);
      }
      const result = await fn.apply(client, msg.args);
      // Applied: a later failJob for the same job must not follow if the thread is lost.
      if (cmdMeta) settled.set(jobKey ?? '', cmdMeta);
      const reply: ClientCallResult = { type: 'client-call-result', callId: msg.callId, result };
      port.postMessage(reply);
    } catch (err: any) {
      const errorMeta = jobCommandErrorMeta(err);
      if (
        cmdMeta &&
        errorMeta &&
        (errorMeta.status === 404 || errorMeta.outcomeUnknown || errorMeta.retriesExhausted)
      ) {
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
