import { type AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Schema, Struct } from "effect";
import {
  AttachmentRefSchema,
  BenchmarkComparisonMatrix,
  WorkflowDetailViewConfigSchema,
  WorkflowViewSectionIdSchema,
  WorkflowViewTabIdSchema,
  type AttachmentRef,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@factorify/application/control-plane/schemas";
import { OptionDescriptorSchema, ProviderModelSchema } from "@factorify/provider-core/model";
import { WorkflowRefSchema } from "@factorify/sdk/protocol";
import { NullableNumber, NullableString } from "./field-schemas";

/**
 * The control plane's answers. An operation that declares its answer gives the type from its contract; the
 * others are Schemas here that the API client decodes them with.
 */
export {
  AttachmentRefSchema,
  WorkflowDetailViewConfigSchema,
  WorkflowViewSectionIdSchema,
  WorkflowViewTabIdSchema,
  type AttachmentRef,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
};
export * from "./rows";

type RunHierarchy = AnswerOf<typeof cp.runs.getRunHierarchy>;
export type ChildWorkflowNode = RunHierarchy["childrenTree"][number];
export type RunActivityRow = RunHierarchy["activities"][number];
export type AgentStreamItemRow = RunHierarchy["streamItems"][number];
export type WorkflowSignalRow = RunHierarchy["signals"][number];
export type AgentMessageRow = RunHierarchy["agentThread"][number];
export type SessionRow = RunHierarchy["sessions"][number];
export type ApprovalRow = RunHierarchy["pendingApprovals"][number];
export type FactoryEventRow = RunHierarchy["events"][number];
export type RunsPageData = AnswerOf<typeof cp.runTelemetry.listRuns>;
/** A run as it is listed. */
export type RunRow = RunsPageData["runs"][number];

export const BanditArmRowSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  slug: Schema.String,
  status: Schema.String,
  optimizer: NullableString,
  config_json: Schema.String,
  trials: Schema.Number,
  successes: Schema.Number,
  reward_sum: Schema.Number,
  total_cost_millicents: Schema.optionalKey(Schema.Number),
  role: Schema.optionalKey(Schema.String),
  ci95: Schema.optionalKey(Schema.Struct({ mean: Schema.Number, ciLow: Schema.Number, ciHigh: Schema.Number })),
  isLeader: Schema.optionalKey(Schema.Boolean),
  recommendedRetire: Schema.optionalKey(Schema.Boolean),
  onFrontier: Schema.optionalKey(Schema.Boolean),
  /** What a GEPA candidate changes, and why. */
  proposal: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ runId: Schema.String, agent: Schema.String, diagnosis: Schema.String, before: Schema.String, after: Schema.String })),
  ),
  updated_at: Schema.optionalKey(Schema.String),
});
export type BanditArmRow = typeof BanditArmRowSchema.Type;

export const CreateBanditArmResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  arm: BanditArmRowSchema,
  configHash: Schema.String,
});

export const DashboardSnapshotDataSchema = Schema.Struct({
  queues: cp.queues.listQueues.output.fields.queues,
  workers: cp.workers.listWorkers.output.fields.workers,
  factories: cp.factories.listFactories.output.fields.factories,
  alerts: cp.studio.listAlerts.output.fields.alerts,
  recentRuns: cp.runTelemetry.listRuns.output.fields.runs,
  analytics: cp.studio.getAnalytics.output.mapFields(Struct.pick(["bucketCounts", "scoreBuckets", "hourlyThroughput"])),
  runtime: cp.studio.getRuntimeMetrics.output.fields.runtime,
  config: cp.studio.getConfig.output.fields.config.mapFields(Struct.pick(["alerts", "spend"])),
  configWarnings: cp.studio.getConfig.output.fields.warnings,
  /** The version of the control plane; null when it is too old to say. */
  version: NullableString,
  spendTodayMillicents: Schema.Number,
});
export type DashboardSnapshotData = typeof DashboardSnapshotDataSchema.Type;

/** What only a run of a typed workflow has: its journal's entries and, while it is queued, what keeps it from starting. */
const WorkflowRunSchema = Schema.Struct({
  workflow: WorkflowRefSchema,
  entries: cp.runs.listRunEntries.output.fields.entries,
  findings: cp.runs.diagnoseRun.output.fields.findings,
});
export type WorkflowRun = typeof WorkflowRunSchema.Type;

const LatestWorkflowRunSchema = Schema.Struct({
  run: cp.runTelemetry.listRuns.output.fields.runs.value,
  entries: cp.runs.listRunEntries.output.fields.entries,
});
export type LatestWorkflowRun = typeof LatestWorkflowRunSchema.Type;
export const FactoryShapeSchema = Schema.Struct({ latest: Schema.NullOr(LatestWorkflowRunSchema) });

/** Everything the page of a run shows. */
export const WorkflowHierarchyDataSchema = Schema.Struct({
  ...cp.runs.getRunHierarchy.output.fields,
  /** Absent for a run from before workflows were code. */
  workflowRun: Schema.optionalKey(WorkflowRunSchema),
});
export type WorkflowHierarchyData = typeof WorkflowHierarchyDataSchema.Type;

/** Whether GEPA is on, how to switch it on when it is not, and the factories that opted in. */
export const GepaStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  howToEnable: NullableString,
  factories: Schema.Array(
    Schema.Struct({
      factoryId: Schema.String,
      agents: Schema.Array(Schema.String),
      /** The last one that was asked for, and why it waits when no worker can carry it out. */
      proposal: Schema.NullOr(Schema.Struct({ runId: Schema.String, status: Schema.String, notice: NullableString })),
    }),
  ),
});
export type GepaState = typeof GepaStateSchema.Type;

/** POST /v1/bandits/gepa/trigger: the run that makes the proposal. */
export const GepaAskedSchema = Schema.Struct({ runId: Schema.String, factoryId: Schema.String, agent: Schema.String, notice: NullableString });

export const BanditsPageDataSchema = Schema.Struct({
  gepa: GepaStateSchema,
  arms: Schema.Array(BanditArmRowSchema),
});
export type BanditsPageData = typeof BanditsPageDataSchema.Type;

export const ApiAckResponseSchema = Schema.Struct({ ok: Schema.optionalKey(Schema.Boolean) });

export type AuditRow = AnswerOf<typeof cp.studio.listAudit>["items"][number];

export type WorkflowScheduleRow = AnswerOf<typeof cp.schedules.listSchedules>["schedules"][number];

const ProviderOAuthFlowViewSchema = Schema.Struct({
  flowId: Schema.String,
  providerId: Schema.String,
  status: Schema.Literals(["pending", "awaiting_url", "awaiting_code", "authenticated", "failed", "cancelled"]),
  authMethod: Schema.String,
  signInUrl: NullableString,
  userCode: NullableString,
  hasSubmittedCode: Schema.Boolean,
  workerId: NullableString,
  detailMessage: NullableString,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export const ProviderCredentialViewSchema = Schema.Struct({
  providerId: Schema.String,
  displayName: Schema.String,
  protocol: Schema.String,
  enabled: Schema.Boolean,
  authMode: Schema.Literals(["oauth", "api_key"]),
  hasApiKey: Schema.Boolean,
  keyHint: NullableString,
  binaryPath: NullableString,
  homePath: NullableString,
  baseUrl: NullableString,
  defaultModel: NullableString,
  isBuiltin: Schema.Boolean,
  oauthStatus: Schema.Literals(["unknown", "authenticated", "unauthenticated", "pending"]),
  oauthAccount: NullableString,
  updatedAt: Schema.String,
  activeOAuthFlow: Schema.NullOr(ProviderOAuthFlowViewSchema),
  /** The models a worker last found, each with the settings it takes. Absent from an older control plane. */
  offered: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        models: Schema.Array(ProviderModelSchema),
        fallbackOptions: Schema.Array(OptionDescriptorSchema),
        reportedAt: Schema.String,
        workerId: NullableString,
      }),
    ),
  ),
});
export type ProviderCredentialView = typeof ProviderCredentialViewSchema.Type;

export type WebhookTriggerView = AnswerOf<typeof cp.webhooks.listWebhooks>["triggers"][number];

const BenchmarkSuiteSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factory_id: Schema.String,
  description: Schema.String,
  baseline_arm_id: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
});

export const BenchmarkSuiteSummarySchema = Schema.Struct({
  ...BenchmarkSuiteSchema.fields,
  caseCount: Schema.Number,
  runCount: Schema.Number,
  lastWinnerArmId: NullableString,
});
export type BenchmarkSuiteSummary = typeof BenchmarkSuiteSummarySchema.Type;

const BenchmarkCaseViewSchema = Schema.Struct({
  id: Schema.String,
  suite_id: Schema.String,
  source_run_id: Schema.String,
  title: Schema.String,
  input_payload_json: Schema.String,
  input_sha256: Schema.String,
  expected_verdict: NullableString,
  baseline_score: NullableNumber,
  created_at: Schema.String,
});

export const BenchmarkSuiteDetailViewSchema = Schema.Struct({
  suite: BenchmarkSuiteSchema,
  cases: Schema.Array(BenchmarkCaseViewSchema),
  runs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      armIds: Schema.Array(Schema.String),
      winnerArmId: NullableString,
      startedAt: Schema.String,
      completedAt: Schema.String,
      matrix: BenchmarkComparisonMatrix,
    }),
  ),
});

export const ProviderResponseSchema = Schema.Struct({ provider: ProviderCredentialViewSchema });
export const ProviderOAuthFlowResponseSchema = Schema.Struct({ flow: ProviderOAuthFlowViewSchema });

const BenchmarkSuiteRefSchema = Schema.Struct({ id: Schema.String, name: Schema.String });

export const BenchmarkSuiteCreatedSchema = Schema.Struct({ suite: BenchmarkSuiteRefSchema });
export const BenchmarkCaseAddedSchema = Schema.Struct({
  ok: Schema.Boolean,
  suite: BenchmarkSuiteRefSchema,
  createdNew: Schema.Boolean,
});
export const BenchmarkRunResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  runId: Schema.String,
  matrix: BenchmarkComparisonMatrix,
});
export const BenchmarkPromoteResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  promoted: Schema.Boolean,
  armId: Schema.String,
});
