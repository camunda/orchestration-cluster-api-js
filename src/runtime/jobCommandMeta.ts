// Job-command failure metadata that must survive worker-thread message boundaries, so a
// threaded handler's failed complete/fail/error is classified like the in-process worker's
// (see classifyJobCommandFailure in ./jobWorker).
import { isJobCommandOperation } from './retry';

/** Job-command failure metadata that must survive a worker-thread message boundary. */
export interface JobCommandErrorMeta {
  operationId?: string;
  status?: number;
  outcomeUnknown?: boolean;
  /** Job key the failed command targeted. */
  jobKey?: string;
  /** Number of attempts made (retry rule, issue #744). */
  attempts?: number;
  /** The command's retries were exhausted. */
  retriesExhausted?: boolean;
}

/** Extract the job-command classification metadata from an error (structured-clone safe). */
export function jobCommandErrorMeta(e: any): JobCommandErrorMeta | undefined {
  if (!e || typeof e !== 'object' || !isJobCommandOperation(e.operationId)) return undefined;
  const meta: JobCommandErrorMeta = { operationId: e.operationId };
  if (typeof e.status === 'number') meta.status = e.status;
  if (e.outcomeUnknown === true) meta.outcomeUnknown = true;
  if (typeof e.jobKey === 'string') meta.jobKey = e.jobKey;
  if (typeof e.attempts === 'number') meta.attempts = e.attempts;
  if (e.retriesExhausted === true) meta.retriesExhausted = true;
  return meta;
}

/** Rebuild an Error carrying job-command metadata received across a thread boundary. */
export function errorWithJobCommandMeta(message: string, meta: unknown): Error {
  const err: any = new Error(message);
  if (meta && typeof meta === 'object') {
    const m = meta as JobCommandErrorMeta;
    if (isJobCommandOperation(m.operationId)) {
      err.operationId = m.operationId;
      if (typeof m.status === 'number') err.status = m.status;
      if (m.outcomeUnknown === true) err.outcomeUnknown = true;
      if (typeof m.jobKey === 'string') err.jobKey = m.jobKey;
      if (typeof m.attempts === 'number') err.attempts = m.attempts;
      if (m.retriesExhausted === true) err.retriesExhausted = true;
    }
  }
  return err;
}
