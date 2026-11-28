// Cancelable promise primitive shared by CamundaClient methods and the standalone
// per-operation functions (`@camunda8/orchestration-cluster-api/fn`). Lives in the
// runtime (not the generated class module) so a per-operation import does not pull
// in the client class.

import { wasSignalSent } from './sendTracking';

export interface CancelablePromise<T> extends Promise<T> {
  cancel(): void;
}

/** @internal */
export function toCancelable<T>(
  factory: (signal: AbortSignal) => Promise<T>,
  meta?: { jobCommand?: string }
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
      if (wasSignalSent(ac.signal)) c.outcomeUnknown = true;
    }
    return c;
  };
  const ac = new AbortController();
  let settled = false;
  let rejectRef: (e: any) => void = () => {};
  const p: any = new Promise<T>((resolve, reject) => {
    rejectRef = reject;
    factory(ac.signal)
      .then((v) => {
        settled = true;
        resolve(v);
      })
      .catch((e) => {
        // If already canceled and fetch produced an abort, translate to CancelSdkError once.
        if (
          ac.signal.aborted &&
          (e?.name === 'AbortError' || /abort|cancel/i.test(e?.message || ''))
        ) {
          return reject(cancelError());
        }
        reject(e);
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
