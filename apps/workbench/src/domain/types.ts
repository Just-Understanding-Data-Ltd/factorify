import { Schema } from "effect";
import { type AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import {
  AttachmentRefSchema,
  BenchmarkComparisonMatrix,
  WebhookFilterRuleSchema,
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
import { FactoryRowSchema, QueueRowSchema, WorkerRowSchema } from "./rows";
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

export const AlertRowSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  severity: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  from_address: Schema.String,
  acknowledged: Schema.Number,
  created_at: Schema.String,
});

const AuditRowSchema = Schema.Struct({
  id: Schema.String,
  actor: Schema.String,
  action: Schema.String,
  resource_type: Schema.String,
  resource_id: Schema.String,
  detail_json: Schema.String,
  created_at: Schema.String,
});
export type AuditRow = typeof AuditRowSchema.Type;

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

export const DashboardAnalyticsSchema = Schema.Struct({
  scoreBuckets: Schema.Array(
    Schema.Struct({ bucket: Schema.String, count: Schema.optionalKey(Schema.Number), cnt: Schema.optionalKey(Schema.Number) }),
  ),
  hourlyThroughput: Schema.Array(
    Schema.Struct({ hour: Schema.String, total: Schema.Number, passed: Schema.Number, failed: Schema.Number }),
  ),
  bucketCounts: Schema.optionalKey(
    Schema.Struct({
      all: Schema.Number,
      "human-approval": Schema.optionalKey(Schema.Number),
      humanApproval: Schema.optionalKey(Schema.Number),
      "in-flight": Schema.optionalKey(Schema.Number),
      inFlight: Schema.optionalKey(Schema.Number),
      queued: Schema.Number,
      paused: Schema.Number,
      passed: Schema.Number,
    }),
  ),
});

export const RuntimeMetricsSchema = Schema.Struct({
  uptimeSec: Schema.Number,
  totalRequests: Schema.Number,
  error5xxCount: Schema.Number,
  p50LatencyMs: Schema.Number,
  p95LatencyMs: Schema.Number,
  p99LatencyMs: Schema.Number,
  rssMb: Schema.Number,
  sqliteWalBytes: Schema.Number,
  sseSubscribers: Schema.Number,
});

const ControlPlaneConfigSnapshotSchema = Schema.Struct({
  /** After how many identical failures in a row a queue is slowed to one run at a time. */
  alerts: Schema.Struct({ andonConsecutiveFailures: Schema.Number }),
  spend: Schema.Struct({
    enforced: Schema.Boolean,
    perRunMaxMillicents: NullableNumber,
    dailyUtcMaxMillicents: NullableNumber,
  }),
});

/** A setting in `config.toml` that does not count as it is written, and what does. */
const ConfigWarningSchema = Schema.Struct({ line: Schema.Number, setting: Schema.String, message: Schema.String });
export const ConfigResponseSchema = Schema.Struct({
  config: ControlPlaneConfigSnapshotSchema,
  // Absent from a control plane that is older than this page.
  warnings: Schema.optionalKey(Schema.Array(ConfigWarningSchema)),
});

export const DashboardSnapshotDataSchema = Schema.Struct({
  queues: Schema.Array(QueueRowSchema),
  workers: Schema.Array(WorkerRowSchema),
  factories: Schema.Array(FactoryRowSchema),
  alerts: Schema.Array(AlertRowSchema),
  approvals: cp.approvals.listApprovals.output.fields.approvals,
  recentRuns: cp.runTelemetry.listRuns.output.fields.runs,
  totalRuns: Schema.Number,
  analytics: Schema.NullOr(DashboardAnalyticsSchema),
  runtime: Schema.NullOr(RuntimeMetricsSchema),
  config: Schema.NullOr(ControlPlaneConfigSnapshotSchema),
  configWarnings: Schema.Array(ConfigWarningSchema),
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

/** POST /v1/schedules/:id/trigger: only "triggered" with runs enqueued anything. */
export const ScheduleTriggerResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  outcome: Schema.optionalKey(Schema.Literals(["triggered", "skipped", "buffered", "duplicate"])),
  createdRunIds: Schema.optionalKey(Schema.Array(Schema.String)),
});
export const ApiAckResponseSchema = Schema.Struct({ ok: Schema.optionalKey(Schema.Boolean) });
const CronPresetSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  cronExpr: Schema.String,
  description: Schema.String,
});

const WorkflowScheduleRowSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  cron_expr: Schema.String,
  timezone: Schema.String,
  status: Schema.Literals(["active", "paused"]),
  overlap_policy: Schema.Literals(["skip", "allow", "buffer_one", "cancel_other"]),
  batch_size: Schema.Number,
  priority: Schema.Literals(["high", "normal", "low"]),
  payload_json: Schema.String,
  next_run_at: Schema.String,
  last_run_at: NullableString,
  last_run_id: NullableString,
  total_runs: Schema.Number,
  skipped_runs: Schema.Number,
  buffered_pending: Schema.Number,
  last_error: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
  upcomingRuns: Schema.Array(Schema.String),
});
export type WorkflowScheduleRow = typeof WorkflowScheduleRowSchema.Type;

export const SchedulesListDataSchema = Schema.Struct({
  schedules: Schema.Array(WorkflowScheduleRowSchema),
  presets: Schema.Array(CronPresetSchema),
});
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

export const WebhookTriggerViewSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.String,
  armId: Schema.String,
  secretHint: Schema.String,
  signatureHeader: Schema.String,
  idempotencyHeader: Schema.String,
  filterRules: Schema.Array(WebhookFilterRuleSchema),
  enabled: Schema.Boolean,
  totalDeliveries: Schema.Number,
  matchedDeliveries: Schema.Number,
  lastDeliveryAt: NullableString,
  ingestPath: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WebhookTriggerView = typeof WebhookTriggerViewSchema.Type;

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
export const EventsPageSchema = Schema.Struct({
  events: cp.runs.getRunHierarchy.output.fields.events,
  nextCursor: NullableString,
  hasMore: Schema.Boolean,
});
export type EventsPage = typeof EventsPageSchema.Type;

export const AuditPageSchema = Schema.Struct({
  items: Schema.Array(AuditRowSchema),
  nextCursor: NullableString,
  hasMore: Schema.Boolean,
});
export type AuditPage = typeof AuditPageSchema.Type;

export const ProviderResponseSchema = Schema.Struct({ provider: ProviderCredentialViewSchema });
export const ProviderOAuthFlowResponseSchema = Schema.Struct({ flow: ProviderOAuthFlowViewSchema });
export const WebhookResponseSchema = Schema.Struct({ trigger: WebhookTriggerViewSchema });
/** POST /v1/webhooks: the signing secret is shown once, here, and never again. */
export const WebhookCreatedSchema = Schema.Struct({ trigger: WebhookTriggerViewSchema, signingSecretOnce: Schema.String });
export type WebhookCreated = typeof WebhookCreatedSchema.Type;

export const WebhookTestResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.String,
  runId: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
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
