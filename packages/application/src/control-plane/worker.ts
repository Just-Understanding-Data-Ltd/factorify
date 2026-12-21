/**
 * What the studio worker (apps/studio-worker) needs from the domains to execute runs it claims from
 * the control plane: run id checks, the event envelope it reports progress with, media probing, R2
 * uploads, and the agent subprocess protocol. No SQLite store, so the worker bundle stays free of it.
 */
export {
  type AgentProtocolKind,
  buildAgentSubprocessEnv,
  buildProtocolSpawnSpec,
  buildSanitizedOAuthEnv,
  normalizeProtocolLine,
} from "@tx-agent-kit/agents";
export {
  type FactoryEventPayloadValue,
  type FactoryEventType,
  isSafeRunId,
  makeFactoryEventEnvelope,
  type MediaItemProbe,
  probeMediaItems,
  probeSingleMediaFile,
  putR2Buffer,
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
} from "./worker-runtime";
