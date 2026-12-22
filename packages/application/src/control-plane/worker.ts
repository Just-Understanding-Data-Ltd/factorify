/**
 * What a worker (packages/worker) needs from the domains to execute runs it claims from
 * the control plane: run id checks, the event envelope it reports progress with, media probing, R2
 * uploads, and the agent subprocess protocol. No SQLite store, so the worker bundle stays free of it.
 */
export {
  agentProviderById,
  type AgentProcess,
  agentProcess,
  type AgentProtocolKind,
  type ChatMessage,
  type CliAgentProvider,
  CLI_AGENT_PROVIDERS,
  buildSanitizedOAuthEnv,
  findAgentProvider,
  loginProcess,
  type NormalizedLineOutput,
  readAgentLine,
  runChatTurn,
  type SignInStatus,
} from "@tx-agent-kit/agents";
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
  AGENT_KILL_GRACE_MS,
  agentWorkspacePath,
  type AttemptAbortReason,
  type ClaimSpendLimits,
  isRetryableStatus,
  leaseRenewalAbort,
  nextRenewDelayMs,
  paidCallRefusal,
  pendingOperatorTurn,
  shutdownBudget,
  spawnUnlessAborted,
  stageFolderPath,
} from "./worker-runtime";
export { importPluginFiles, type PluginFile } from "./plugin-files";
export type { SessionUpsertInput } from "./schemas";
export type { AgentMessageCreateInput, AgentStreamItemUpsertInput } from "./schemas-execution";
