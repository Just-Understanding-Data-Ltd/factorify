import { Schema } from "effect";
import { ExecutionTimeoutSecSchema, RunPayloadJsonSchema, RunPrioritySchema } from "@domains/factory-runs/api";
import { WorkerInstanceId } from "@domains/hosts/api";
import { LEASE_TTL_MAX_SEC } from "@factorify/config/schema";
import { ArmStatusSchema } from "@factorify/sdk/factory-settings";
import { WORKSPACE_ID_HAS, WorkspaceIdSchema } from "@factorify/sdk/protocol";

export { ARM_MARKS } from "@domains/bandit-arms/api";
export { artifactUrl, ATTACHMENT_ENDINGS, CLOSING_EVENTS, isHumanApprovalSignal, isTerminalRunStatus, RUN_STATUSES } from "@domains/factory-runs/api";
export { ControlPlaneError } from "@factorify/runtime";

export {
  BenchmarkComparisonMatrix,
  computeUpcomingFireIsos,
  defaultWorkflowDetailViewConfig,
  FactoryInputFieldSchema,
  isHeaderName,
  matchesWebhookFilters,
  MAX_BATCH_SIZE,
  parseCronExpression,
  readJsonPath,
  takesEitherDay,
  WorkflowDetailViewConfigSchema,
  WorkflowViewTabIdSchema,
  type FactoryInputField,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@domains/factories/api";

/** Which of the worker's registered capabilities it has room for now; all of them when absent. It can only narrow them. */
const AvailableCapabilities = Schema.optional(Schema.Array(Schema.String));

/** The worker's registered capabilities decide what it may run. */
export const WorkerClaimInputSchema = Schema.Struct({
  available: AvailableCapabilities,
  /** Sets of capabilities that it has room for one by one but not together: it is given no run whose next step needs all of one of them. */
  noRoomFor: Schema.optional(Schema.Array(Schema.Array(Schema.String))),
  instanceId: WorkerInstanceId,
});

/** A run that a worker gives back. */
export const WorkerCompleteInputSchema = Schema.Struct({
  runId: Schema.String,
  /** The attempt number from claim: a stale attempt is refused with 409, and it is required. */
  attempt: Schema.Finite,
  stageId: Schema.String,
  ok: Schema.Literal(false).annotate({
    message: "This call only gives a run back, so ok must be false. When its workflow has ended, end the run with finish-run",
  }),
  durationMs: Schema.Finite,
  errorSignature: Schema.optional(Schema.String),
  errorMessage: Schema.optional(Schema.String),
  /**
   * Whether the failure may succeed on another attempt (a provider outage, not bad
   * input). A retryable failure requeues the run after the [retry] backoff while it has attempts
   * left; absent means false, so the run fails at once.
   */
  retryable: Schema.optional(Schema.Boolean),
  costMillicents: Schema.optional(Schema.Finite),
  providerId: Schema.optional(Schema.String),
});
export type WorkerCompleteInput = typeof WorkerCompleteInputSchema.Type;

/** How many runs may be asked for at once. */
export const MAX_BATCH_ITEMS = 500;

const Item = Schema.Struct({ runId: Schema.optional(Schema.String), title: Schema.String, payloadJson: RunPayloadJsonSchema });
/** Refuses what an item cannot hold: an `armId` that is meant for one item would otherwise be left out without a word. */
const PushItem = Schema.StructWithRest(Item, [Schema.Record(Schema.String, Schema.Json)]).check(
  Schema.makeFilter((item) => {
    const others = Object.keys(item).filter((name) => !(name in Item.fields));
    return others.length === 0 ? undefined : `An item takes ${Object.keys(Item.fields).join(", ")}, and not ${others.join(", ")}. An arm or a priority is given beside \`items\`, for all of them`;
  }),
);

/** The workspace that new runs belong to. They belong to none when it is left out. */
export const RunWorkspace = Schema.optional(WorkspaceIdSchema).annotate({
  description: `The workspace that the runs belong to: a name of your own for a tenant, a team or a project, of ${WORKSPACE_ID_HAS}. Left out, they belong to none.`,
});

export const QueuePushBodySchema = Schema.Struct({
  factoryId: Schema.String,
  armId: Schema.optional(Schema.String),
  priority: Schema.optional(RunPrioritySchema),
  executionTimeoutSec: ExecutionTimeoutSecSchema,
  workspaceId: RunWorkspace,
  items: Schema.Array(PushItem),
});
export type QueuePushBody = typeof QueuePushBodySchema.Type;

/** The one rule for how long a worker lease lasts, on claim and on renewal. One set in config.toml is never cut short. */
const LEASE_TTL_MIN_SEC = 15;
export const clampLeaseTtlSec = (seconds: number): number =>
  Number.isFinite(seconds) ? Math.max(LEASE_TTL_MIN_SEC, Math.min(LEASE_TTL_MAX_SEC, seconds)) : LEASE_TTL_MIN_SEC;

export const WorkerRenewLeaseInputSchema = Schema.Struct({
  runId: Schema.String,
  /** The attempt number from claim: a stale attempt does not renew, and it is required. */
  attempt: Schema.Finite,
  leaseTtlSec: Schema.optional(Schema.Finite),
});

export const TopicProposalInputSchema = Schema.Struct({
  factoryId: Schema.String,
  armId: Schema.optional(Schema.String),
  workspaceId: RunWorkspace,
  topics: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      payloadJson: Schema.String,
    }),
  ),
});
export type TopicProposalInput = typeof TopicProposalInputSchema.Type;

export * from "./schemas-execution";

export const BanditSelectInputSchema = Schema.Struct({
  factoryId: Schema.String,
  minShareFloor: Schema.optional(Schema.Finite),
  seed: Schema.optional(Schema.Finite),
});

export const BanditDecayInputSchema = Schema.Struct({
  factoryId: Schema.optional(Schema.String),
  decayFactor: Schema.optional(Schema.Finite),
});

export const BanditArmStatusInputSchema = Schema.Struct({
  status: ArmStatusSchema,
});

export interface SseEvent {
  readonly type: string;
  readonly timestamp: string;
  readonly payload: Readonly<Record<string, string | number | boolean | null>>;
}
