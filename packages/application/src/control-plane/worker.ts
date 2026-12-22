/**
 * What a worker (packages/worker) needs from the domains to execute runs it claims from
 * the control plane: run id checks, the event envelope it reports progress with, media probing
 * and R2 uploads. No SQLite store, so the worker bundle stays free of it.
 */
export {
  fillPrompt,
  MAX_STAGE_OUTPUT_CHARS,
  readVerdict,
  type StageInput,
  StageInputSchema,
  type StageResult,
  type WorkStage,
  WorkStageSchema,
} from "@tx-agent-kit/factories/api";
export {
  type HostLoad,
  initialLaneState,
  type Lane,
  lane,
  type LaneState,
  nextLaneState,
  parseLanes,
} from "@tx-agent-kit/hosts/api";
export {
  buildR2SignedRequest,
  type FactoryEventPayloadValue,
  type FactoryEventType,
  isPlannedRun,
  pinnedWorkflow,
  isSafeRunId,
  makeFactoryEventEnvelope,
  type MediaItemProbe,
  probeMediaItems,
  probeSingleMediaFile,
  putR2Buffer,
  putR2File,
  sha256Hex,
  summarizeProbedItems,
} from "@tx-agent-kit/factory-runs";
export {
  abortedAttemptReport,
  agentWorkspacePath,
  type AttemptAbortReason,
  type ClaimSpendLimits,
  isRetryableStatus,
  leaseRenewalAbort,
  nextRenewDelayMs,
  paidCallRefusal,
  pendingOperatorTurn,
  shutdownBudget,
  runFolderPath,
  stageFolderPath,
} from "./worker-runtime";
export { importPluginFiles, type PluginFile } from "./plugin-files";
export type { SessionUpsertInput } from "./schemas";
export type { AgentMessageCreateInput, AgentStreamItemUpsertInput } from "./schemas-execution";
