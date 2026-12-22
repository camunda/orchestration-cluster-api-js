// Entry point: export Camunda class, key types, and errors.
import { createCamundaClient } from './gen/CamundaClient';
import { type CamundaClientLoose, createCamundaClientLoose, type Loose } from './loose';

// Re-export all public types from CamundaClient (Input, Consistency, CancelablePromise, etc.)
export * from './gen/CamundaClient';
export { SPEC_HASH } from './gen/specHash';
export * from './gen/types.gen';
export {
  type CamundaResultClient,
  createCamundaResultClient,
  isErr,
  isOk,
  type Result,
} from './resultClient';
export type { BackpressureSeverity, HttpPermit } from './runtime/backpressure';
export {
  type Clock,
  createEngineClock,
  createLiveClock,
  createTestClock,
  type EngineClock,
  type EngineClockTarget,
  type HandlerClock,
  liveClock,
  type TestClock,
} from './runtime/clock';
export type {
  BackpressureSdkError,
  OutcomeUnknownSdkError,
  PresentWhenUnsupportedError,
  SdkError,
} from './runtime/errors';
export {
  CamundaValidationError,
  EventualConsistencyTimeoutError,
  isBackpressureSdkError,
  isOutcomeUnknownSdkError,
  isPresentWhenUnsupportedError,
  isSdkError,
} from './runtime/errors';
export {
  ConnectTimeoutError,
  FalconUnavailableError,
  MalformedFrameError,
  SubmissionTimeoutError,
} from './runtime/falcon/errors';
export type {
  JobStream,
  JobStreamSubscribeOptions,
  JobStreamTransport,
  JobSubscription,
  OpenJobStreamOptions,
} from './runtime/falcon/jobStream';
export type {
  WorkerTransportKind,
  WorkerTransportMode,
} from './runtime/falcon/selection';
export type { EnrichedActivatedJob, EnrichedActivatedJobOf } from './runtime/jobActions';
export {
  type JobCompletionOptions,
  JobFailureError,
  type JobFailureOptions,
} from './runtime/jobFailure';
// Public re-exports for worker API
export type { Job, JobActionReceipt, JobWorker, JobWorkerConfig } from './runtime/jobWorker';
export { JobActionReceipt as JobActionReceiptSymbol } from './runtime/jobWorker';
export type { CreateLoggerOptions } from './runtime/logger';
// Pagination engine: the low-level escape hatch (`nextPageRequest`, `paginate`)
// plus the public types describing `.paginate(...)` on every search operation.
export {
  type FetchPage,
  nextPageRequest,
  type PaginateOptions,
  type PaginationMode,
  type Paginator,
  paginate,
  type SearchBody,
  type SearchPageRequest,
  type SearchPageResponse,
  type SearchResponse,
} from './runtime/pagination';
export {
  createSeededRandom,
  liveRandom,
  type RandomSource,
  SEED_ENV_VAR,
  type SeededRandom,
  seededRandomFromEnv,
} from './runtime/random';
export type { HttpRetryPolicy, OperationOptions } from './runtime/retry';
export type {
  SearchPaginateOptions,
  SearchPaginationApi,
  WithSearchPagination,
} from './runtime/searchPagination';
export { Secret, type SecretLike } from './runtime/secret';
export type { SupportLogger } from './runtime/supportLogger';
export type { TelemetryHooks } from './runtime/telemetry';
export type {
  ThreadedJob,
  ThreadedJobHandler,
  ThreadedJobWorker,
  ThreadedJobWorkerConfig,
} from './runtime/threadedJobWorker';
export type { ThreadPool } from './runtime/threadPool';
// Typed variable map (DTO-driven variable search)
export {
  type AnyVariableSchema,
  collectTypedVariables,
  type TypedVariableItem,
  type TypedVariablePage,
  TypedVariablesError,
  VariableCollector,
  VariableDeserializationError,
  VariableMap,
  VariableScopeCollisionError,
  variableNamesFromSchema,
} from './runtime/typedVariables';
export type { AuthHeadersHookContext } from './runtime/unauthorizedRetry';
// Runtime types used in public signatures
export type { AuthStrategy, CamundaConfig, ValidationMode } from './runtime/unifiedConfiguration';
// eventualPoll unified with result mode; no separate export
export { type CamundaClientLoose, createCamundaClientLoose, type Loose };
export default createCamundaClient;
