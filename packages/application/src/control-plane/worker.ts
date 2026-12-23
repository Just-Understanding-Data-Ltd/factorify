/**
 * What a worker (packages/worker) needs from the domains to execute runs it claims from
 * the control plane: the event envelope it reports progress with and
 * R2 uploads. No SQLite store, so the worker bundle stays free of it.
 */
export {
  hasOwnRoom,
  type HostLoad,
  initialResourceState,
  mayStart,
  nextResourceState,
  nextToStart,
  othersQueue,
  parseWorkerQueues,
  readWorkerQueues,
  resourceKey,
  type ResourceState,
  slotsLeft,
  type WaitingTask,
  type WorkerQueue,
  type WorkerLoad,
  workerQueue,
  type WorkerQueueLoad,
  type WorkerQueueSettings,
  workerQueueText,
  type WorkerResource,
} from "@domains/hosts/api";
export type { WorkerOAuthReport } from "@domains/agents";
export type { ClaimSpendLimits } from "@domains/spend/api";
export type { PaidCallLimits } from "@domains/spend";
export {
  buildR2SignedRequest,
  type FactoryEventPayloadValue,
  type FactoryEventType,
  pinnedWorkflow,
  makeFactoryEventEnvelope,
  MEDIA_PROBE_ENRICHER,
  putR2File,
  type R2S3Config,
  sha256OfFile,
} from "@domains/factory-runs";
export {
  abortedAttemptReport,
  type AttemptAbortReason,
  isRetryableStatus,
  leaseRenewalAbort,
  nextRenewDelayMs,
  paidCallRefusal,
  pendingOperatorTurn,
  shutdownBudget,
  runFolderPath,
  runFoldersOf,
} from "./worker-runtime";
export { importPluginFiles, type PluginFile } from "./plugin-files";
export type { SessionUpsertInput } from "./schemas";
export type { AgentMessageCreateInput, AgentStreamItemUpsertInput } from "./schemas-execution";
