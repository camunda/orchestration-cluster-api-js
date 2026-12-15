// Cancelable promise primitive shared by CamundaClient methods and the standalone
// per-operation functions (`@camunda8/orchestration-cluster-api/fn`). Lives in the
// runtime (not the generated class module) so a per-operation import does not pull
// in the client class.

import { wasSignalSent } from './sendTracking';

export interface CancelablePromise<T> extends Promise<T> {
  cancel(): void;
}

const BODY_CACHE = Symbol.for('@camunda8/orchestration-cluster-api/bodyCache');

/** @internal */
export function toCancelable<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  meta?: { jobCommand?: string; jobKey?: unknown }
): CancelablePromise<T> {
  // A cancelled job command (completeJob / failJob / throwJobError) may already have been
  // sent and applied, so its CancelSdkError carries the operation and, when the request
  // reached the send stage, outcomeUnknown; the worker then sends no follow-up failJob
  // (see classifyJobCommandFailure). A cancel before send keeps the normal path.
  const cancelError = () => {
    const c = new Error('Cancelled') as any;
    c.name = 'CancelSdkError';
    if (meta?.jobCommand) {
      c.operationId = meta.jobCommand;
      if (meta.jobKey != null) c.jobKey = String(meta.jobKey);
      if (wasSignalSent(ac.signal)) c.outcomeUnknown = true;
    }
    return c;
  };
  // Record which job a failed job command targeted, so a worker only suppresses its
  // follow-up failJob when the failed command was for the job it is processing.
  const tagJobKey = (e: any) => {
    if (meta?.jobCommand && meta.jobKey != null && e && typeof e === 'object') {
      try {
        if (e.jobKey === undefined) e.jobKey = String(meta.jobKey);
      } catch {
        /* frozen error object */
      }
    }
    return e;
  };
  const ac = new AbortController();
  // One signal per call, passed on every HTTP retry attempt: the generated client caches the
  // serialized request body here so a retry does not serialize it again (#974,
  // hooks/post/660-serialize-body-once.ts).
  // Cleared once the factory settles so a retained, completed promise does not keep the
  // request body and its serialized form alive.
  (ac.signal as unknown as Record<symbol, object | undefined>)[BODY_CACHE] = {};
  const dropCache = () => {
    delete (ac.signal as unknown as Record<symbol, object | undefined>)[BODY_CACHE];
  };
  let settled = false;
  let rejectRef: (e: any) => void = () => {};
  const p: any = new Promise<T>((resolve, reject) => {
    rejectRef = reject;
    factory(ac.signal)
      .then((v) => {
        dropCache();
        settled = true;
        resolve(v);
      })
      .catch((e) => {
        dropCache();
        // If already canceled and fetch produced an abort, translate to CancelSdkError once.
        if (
          ac.signal.aborted &&
          (e?.name === 'AbortError' || /abort|cancel/i.test(e?.message || ''))
        ) {
          return reject(cancelError());
        }
        reject(tagJobKey(e));
      });
  });
  p.cancel = () => {
    if (ac.signal.aborted) return; // idempotent
    ac.abort();
    // If underlying promise hasn't settled yet, proactively reject with CancelSdkError.
    if (!settled) {
      rejectRef(cancelError());
    }
  };
  return p as CancelablePromise<T>;
}
