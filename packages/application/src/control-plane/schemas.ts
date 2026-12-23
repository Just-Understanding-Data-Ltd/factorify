import { Data, Schema } from "effect";
import type { AnnotationViewConfig } from "@factorify/annotations/api";
import { WorkerLoadSchema } from "@factorify/hosts/api";
import type { Improve, RewardFormula } from "@factorify/sdk/factory-settings";
import { WorkflowRefSchema } from "@factorify/sdk/protocol";
import { AgentSchema } from "@factorify/sdk/settings";
import { AgentProtocolSchema, ExecutionTimeoutSecSchema, RunPrioritySchema } from "./schemas-execution";

export class ControlPlaneError extends Data.TaggedError("ControlPlaneError")<{
  readonly code:
    | "bad_request"
    | "not_found"
    | "conflict"
    | "unauthorized"
    | "payload_too_large"
    | "db_error"
    | "external_error";
  readonly message: string;
}> {}

export const OutputTypeSchema = Schema.Literals([
  "video/mp4",
  "image/png",
  "image/carousel",
  "text/markdown",
  "audio/mpeg",
  "web/bundle",
  "application/json",
]);
export type OutputType = typeof OutputTypeSchema.Type;

export {
  AnnotationActionButtonSchema,
  ViewerPanelSchema,
  AnnotationViewConfigSchema,
  type AnnotationViewConfig,
  defaultAnnotationViewConfig,
} from "@factorify/annotations/api";

export {
  BenchmarkComparisonMatrix,
  defaultWorkflowDetailViewConfig,
  FactoryPayloadFieldSchema,
  WebhookFilterRuleSchema,
  WorkflowDetailViewConfigSchema,
  WorkflowViewSectionIdSchema,
  WorkflowViewTabIdSchema,
  type FactoryPayloadField,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@factorify/factories/api";

export const WorkerRegisterInputSchema = Schema.Struct({
  workerId: Schema.String,
  hostSlug: Schema.String,
  name: Schema.String,
  capabilities: Schema.Array(Schema.String),
  maxConcurrency: Schema.optional(Schema.Number),
  version: Schema.optional(Schema.String),
  /** The typed workflows it can carry out, each `name@version`. It is given no run of any other workflow. */
  workflows: Schema.optional(Schema.Array(Schema.String)),
  /** True from a worker that was already running and only changed what it offers: if it was drained, it stays drained. */
  refresh: Schema.optional(Schema.Boolean),
});
export type WorkerRegisterInput = typeof WorkerRegisterInputSchema.Type;

export const WorkerHeartbeatInputSchema = Schema.Struct({
  inFlight: Schema.Number,
  cwnd: Schema.optional(Schema.Number),
  rttEwmaMs: Schema.optional(Schema.Number),
  ramFreeGb: Schema.optional(Schema.Number),
  swapUsedMb: Schema.optional(Schema.Number),
  diskFreeGb: Schema.optional(Schema.Number),
  /** Its worker queues, and how busy its processor and GPU are; absent from an older worker. */
  load: Schema.optional(WorkerLoadSchema),
});
export type WorkerHeartbeatInput = typeof WorkerHeartbeatInputSchema.Type;

/** Which of the worker's registered capabilities it has room for now; all of them when absent. It can only narrow them. */
const AvailableCapabilities = Schema.optional(Schema.Array(Schema.String));

/** The worker's registered capabilities decide what it may run. */
export const WorkerClaimInputSchema = Schema.Struct({
  available: AvailableCapabilities,
});

export const WorkerCompleteInputSchema = Schema.Struct({
  runId: Schema.String,
  /** The attempt number from claim: a stale attempt is refused with 409, and it is required. */
  attempt: Schema.Number,
  stageId: Schema.String,
  ok: Schema.Boolean,
  durationMs: Schema.Number,
  outputJson: Schema.optional(Schema.String),
  errorSignature: Schema.optional(Schema.String),
  errorMessage: Schema.optional(Schema.String),
  /**
   * For ok false: whether the failure may succeed on another attempt (a provider outage, not bad
   * input). A retryable failure requeues the run after the [retry] backoff while it has attempts
   * left; absent means false, so the run fails at once.
   */
  retryable: Schema.optional(Schema.Boolean),
  costMillicents: Schema.optional(Schema.Number),
  providerId: Schema.optional(Schema.String),
  artifactUri: Schema.optional(Schema.String),
  artifactSha256: Schema.optional(Schema.String),
  artifactMimeType: Schema.optional(Schema.String),
  artifactBytes: Schema.optional(Schema.Number),
  rubricScore0to100: Schema.optional(Schema.Number),
  blockerCount: Schema.optional(Schema.Number),
  sessionId: Schema.optional(Schema.String),
});
export type WorkerCompleteInput = typeof WorkerCompleteInputSchema.Type;

export const QueuePushBodySchema = Schema.Struct({
  factoryId: Schema.String,
  armId: Schema.optional(Schema.String),
  priority: Schema.optional(RunPrioritySchema),
  executionTimeoutSec: ExecutionTimeoutSecSchema,
  items: Schema.Array(
    Schema.Struct({
      runId: Schema.optional(Schema.String),
      title: Schema.String,
      payloadJson: Schema.String,
    }),
  ),
});
export type QueuePushBody = typeof QueuePushBodySchema.Type;

export const ApprovalResolveInputSchema = Schema.Struct({
  decision: Schema.Literals(["approved", "rejected", "rewind"]),
  reviewer: Schema.String,
  note: Schema.optional(Schema.String),
  /** The step a rewind goes back to; without one, where the review says, else the step before it. */
  rewindToStage: Schema.optional(Schema.String),
  verdictActionId: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  criterionOverridesJson: Schema.optional(Schema.String),
});
export type ApprovalResolveInput = typeof ApprovalResolveInputSchema.Type;

export const AnnotationCreateInputSchema = Schema.Struct({
  runId: Schema.String,
  factoryId: Schema.String,
  verdict: Schema.Literals(["good", "bad", "rewind"]),
  reviewer: Schema.String,
  note: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  criterionOverridesJson: Schema.optional(Schema.String),
  aiPassed: Schema.optional(Schema.Boolean),
});
export type AnnotationCreateInput = typeof AnnotationCreateInputSchema.Type;

export const MetricIngestInputSchema = Schema.Struct({
  metricKey: Schema.String,
  value: Schema.Number,
  unit: Schema.Literals(["count", "ratio", "percent", "seconds", "currency", "score"]),
  source: Schema.Literals(["manual", "export", "webhook", "api", "website", "connector"]),
  observedAt: Schema.optional(Schema.String),
  lagHours: Schema.optional(Schema.Number),
  tagsJson: Schema.optional(Schema.String),
});
export type MetricIngestInput = typeof MetricIngestInputSchema.Type;

export const ExternalRefLookupSchema = Schema.Struct({
  system: Schema.NonEmptyString,
  kind: Schema.NonEmptyString,
  externalId: Schema.NonEmptyString,
});
export type ExternalRefLookup = typeof ExternalRefLookupSchema.Type;

export const ExternalRefRecordInputSchema = Schema.Struct({
  runId: Schema.NonEmptyString,
  system: Schema.NonEmptyString,
  kind: Schema.NonEmptyString,
  externalId: Schema.NonEmptyString,
  url: Schema.optional(Schema.String),
  publishedAt: Schema.NonEmptyString,
  stepName: Schema.optional(Schema.String),
});
export type ExternalRefRecordInput = typeof ExternalRefRecordInputSchema.Type;

export const MetricRecordInputSchema = Schema.Struct({
  ...MetricIngestInputSchema.fields,
  /** Target run id, or omit and pass `ref` instead. */
  runId: Schema.optional(Schema.String),
  /** External ref identifying the run; derives `lagHours` from `publishedAt` and `observedAt` unless `lagHours` is given. */
  ref: Schema.optional(ExternalRefLookupSchema),
});
export type MetricRecordInput = typeof MetricRecordInputSchema.Type;

export const SessionUpsertInputSchema = Schema.Struct({
  sessionId: Schema.String,
  runId: Schema.optional(Schema.String),
  stageId: Schema.optional(Schema.String),
  protocol: AgentProtocolSchema,
  providerId: Schema.String,
  nativeSessionId: Schema.String,
  workspacePath: Schema.optional(Schema.String),
  parentSessionId: Schema.optional(Schema.String),
  forkedFromTurn: Schema.optional(Schema.Number),
  status: Schema.optional(Schema.Literals(["active", "paused", "completed", "failed"])),
});
export type SessionUpsertInput = typeof SessionUpsertInputSchema.Type;

/**
 * The one rule for how long a worker lease lasts, on claim and on renewal. The upper bound is the
 * [workers] lease_reclaim_ttl_sec maximum, so a configured TTL is never cut short.
 */
const LEASE_TTL_MIN_SEC = 15;
const LEASE_TTL_MAX_SEC = 3600;
export const clampLeaseTtlSec = (seconds: number): number =>
  Number.isFinite(seconds) ? Math.max(LEASE_TTL_MIN_SEC, Math.min(LEASE_TTL_MAX_SEC, seconds)) : LEASE_TTL_MIN_SEC;

export const WorkerRenewLeaseInputSchema = Schema.Struct({
  runId: Schema.String,
  /** The attempt number from claim: a stale attempt does not renew, and it is required. */
  attempt: Schema.Number,
  leaseTtlSec: Schema.optional(Schema.Number),
});
export type WorkerRenewLeaseInput = typeof WorkerRenewLeaseInputSchema.Type;

export const TopicProposalInputSchema = Schema.Struct({
  factoryId: Schema.String,
  armId: Schema.optional(Schema.String),
  topics: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      payloadJson: Schema.String,
    }),
  ),
});
export type TopicProposalInput = typeof TopicProposalInputSchema.Type;

export * from "./schemas-execution";

export const ProposalStatusSchema = Schema.Literals([
  "queued",
  "running",
  "collecting",
  "awaiting_decision",
  "activated",
  "retired",
  "refused",
  "failed",
  "cancelled",
]);
export type ProposalStatusValue = typeof ProposalStatusSchema.Type;

export const ProposalPreviewInputSchema = Schema.Struct({
  factoryId: Schema.String,
  /** The arm to improve; by default the best one that is active. */
  parentArmId: Schema.optional(Schema.String),
  /** One of the factory's `improve.agents`; by default they take turns. */
  agent: Schema.optional(Schema.String),
});
export type ProposalPreviewInput = typeof ProposalPreviewInputSchema.Type;

export const ProposalCreateInputSchema = Schema.Struct({
  ...ProposalPreviewInputSchema.fields,
  /** Optional idempotency key: the same key and input returns the first proposal; a different input is a conflict. */
  idempotencyKey: Schema.optional(Schema.String),
});
export type ProposalCreateInput = typeof ProposalCreateInputSchema.Type;

export const ProposalCancelInputSchema = Schema.Struct({
  reason: Schema.optional(Schema.String),
});
export type ProposalCancelInput = typeof ProposalCancelInputSchema.Type;

export const ProposalDecideInputSchema = Schema.Struct({
  decision: Schema.Literals(["activate", "retire"]),
});
export type ProposalDecideInput = typeof ProposalDecideInputSchema.Type;

export const BanditSelectInputSchema = Schema.Struct({
  factoryId: Schema.String,
  minShareFloor: Schema.optional(Schema.Number),
  seed: Schema.optional(Schema.Number),
  pacingEnabled: Schema.optional(Schema.Boolean),
});
export type BanditSelectInput = typeof BanditSelectInputSchema.Type;

export const BanditDecayInputSchema = Schema.Struct({
  factoryId: Schema.optional(Schema.String),
  decayFactor: Schema.optional(Schema.Number),
});
export type BanditDecayInput = typeof BanditDecayInputSchema.Type;

export const BanditArmStatusInputSchema = Schema.Struct({
  status: Schema.Literals(["active", "candidate", "retired"]),
});
export type BanditArmStatusInput = typeof BanditArmStatusInputSchema.Type;

const FunnelStepDefinitionSchema = Schema.Struct({
  stageId: Schema.String,
  metricKey: Schema.String,
  label: Schema.String,
});

export const FunnelEvalInputSchema = Schema.Struct({
  funnel: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    entryMetricKey: Schema.String,
    steps: Schema.Array(FunnelStepDefinitionSchema),
  }),
  metrics: Schema.Record(Schema.String, Schema.Number),
});
export type FunnelEvalInput = typeof FunnelEvalInputSchema.Type;

export const EnrichmentUpsertInputSchema = Schema.Struct({
  enricherId: Schema.String,
  schemaVersion: Schema.optional(Schema.String),
  artifactSha256: Schema.optional(Schema.String),
  transcriptText: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  itemsJson: Schema.optional(Schema.String),
  featuresJson: Schema.optional(Schema.String),
  embeddingModel: Schema.optional(Schema.String),
  embeddingVector: Schema.optional(Schema.Array(Schema.Number)),
});
export type EnrichmentUpsertInput = typeof EnrichmentUpsertInputSchema.Type;

export const SimilarityQueryInputSchema = Schema.Struct({
  embeddingVector: Schema.Array(Schema.Number),
  embeddingModel: Schema.optional(Schema.String),
  threshold: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  excludeRunId: Schema.optional(Schema.String),
});
export type SimilarityQueryInput = typeof SimilarityQueryInputSchema.Type;

export interface SseEvent {
  readonly type: string;
  readonly timestamp: string;
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
}

/** A vertical factory without its annotation view, reward and improve, which are checked on their own. */
export const VerticalFactoryCoreSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  outputType: OutputTypeSchema,
  /** The typed workflow its runs carry out. */
  workflow: WorkflowRefSchema,
  /** The workflow's named agents, which arms may set differently. */
  agents: Schema.optional(Schema.Array(AgentSchema)),
  defaultRubricId: Schema.String,
  approvalMode: Schema.Literals(["needs_human_approve", "auto_approve"]),
  autoApproveMinScore: Schema.optional(Schema.Number),
});

export type VerticalFactorySpec = typeof VerticalFactoryCoreSchema.Type & {
  readonly defaultAnnotationView?: AnnotationViewConfig;
  /** Opt-in: what a run earns its arm, from its score and from metrics. */
  readonly reward?: RewardFormula;
  readonly improve?: Improve;
};

export const VerticalRubricSpecSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  passThreshold: Schema.Number,
  criteriaJson: Schema.String,
});
type VerticalRubricSpec = typeof VerticalRubricSpecSchema.Type;

export const VerticalArmSpecSchema = Schema.Struct({
  id: Schema.String,
  factoryId: Schema.String,
  slug: Schema.String,
  status: Schema.Literals(["active", "candidate", "retired"]),
  configJson: Schema.String,
});
type VerticalArmSpec = typeof VerticalArmSpecSchema.Type;

export interface FactorifyVerticalPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly factories: ReadonlyArray<VerticalFactorySpec>;
  readonly rubrics: ReadonlyArray<VerticalRubricSpec>;
  readonly arms: ReadonlyArray<VerticalArmSpec>;
}
