/**
 * What a worker (packages/worker) needs from the domains to execute runs it claims from
 * the control plane: the event envelope it reports progress with and
 * R2 uploads. No SQLite store, so the worker bundle stays free of it.
 */
export {
  hasOwnRoom,
  type HostLoad,
  initialResourceState,
  isAgentQueue,
  mayStart,
  nextResourceState,
  nextToStart,
  othersQueue,
  parseWorkerQueues,
  queueFor,
  readWorkerQueues,
  resourceKey,
  type ResourceState,
  slotsLeft,
  type WaitingTask,
  type WorkerQueue,
  workerQueue,
  type WorkerQueueLoad,
  type WorkerQueueSettings,
  workerQueueText,
  type WorkerResource,
} from "@domains/hosts/api";
export type { AgentMessageCreateInput, AgentStreamItemUpsertInput, SessionUpsertInput, WorkerOAuthReport } from "@domains/agents";
export type { ClaimSpendLimits } from "@domains/spend/api";
export type { PaidCallLimits } from "@domains/spend";
export {
  attemptFolder,
  buildR2SignedRequest,
  type FactoryEventPayloadValue,
  type FactoryEventType,
  keepFile,
  pinnedWorkflow,
  makeFactoryEventEnvelope,
  MEDIA_PROBE_ENRICHER,
  openR2ObjectStream,
  publishedR2Key,
  putR2Buffer,
  putR2File,
  type R2S3Config,
  sha256OfFile,
  sha256OfR2Object,
  transferTimeoutMs,
} from "@domains/factory-runs";
export {
  abortedAttemptReport,
  type AttemptAbortReason,
  leaseRenewalAbort,
  nextRenewDelayMs,
  paidCallRefusal,
  pendingOperatorTurn,
  SHUTDOWN_SIGNATURE,
  shutdownBudget,
  runFolderPath,
  runFoldersOf,
} from "./workflows/worker-runtime";
export { definitionOf, foldersWithoutPlugin, importPluginFile, importPluginFiles, type PluginFile } from "./workflows/plugin-files";
