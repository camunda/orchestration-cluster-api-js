// Effect subpath entry: opt-in import '@camunda8/orchestration-cluster-api/effect'.
// `effect` is an OPTIONAL peer dependency — only this subpath pulls it in.
export {
  CamundaEffect,
  type CamundaEffectClient,
  type CamundaEffectOptions,
  CamundaGenericError,
  CamundaValidationError,
  createCamundaEffectClient,
  type DomainError,
  type DomainErrorTag,
  type Effectify,
  type EffectPaginateOptions,
  type EffectPaginator,
  EventualConsistencyTimeout,
  eventually,
  type FnKeys,
  HttpError,
  layer,
  retryWithBackoff,
  sampleBackpressure,
  withTimeout,
} from '../effect';
export {
  type CamundaConfig,
  type CamundaConfigLayerOptions,
  camundaConfig,
  layerFromConfig,
} from '../effect-config';
export {
  type BackpressureStateLike,
  type CamundaEffectObservabilityOptions,
  CamundaMetrics,
  recordBackpressureState,
  toTraceparent,
} from '../effect-observability';
export {
  type ActivateJobsStreamOptions,
  activateJobsStream,
  type CamundaEffectWorkerHandle,
  type CompleteVars,
  createCamundaEffectWorker,
  type EffectWorkerConfig,
  type Job,
  type JobError,
  type JobHandler,
  RetryableJobError,
  runWorkerLoop,
  TerminalJobError,
  workerLayer,
} from '../effect-worker';
