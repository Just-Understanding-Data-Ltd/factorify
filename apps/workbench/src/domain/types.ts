import { Schema } from "effect";
import {
  AnnotationViewConfigSchema,
  AttachmentRefSchema,
  WorkflowDetailViewConfigSchema,
  WorkflowViewSectionIdSchema,
  WorkflowViewTabIdSchema,
  type AnnotationViewConfig,
  type AttachmentRef,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
} from "@tx-agent-kit/application/control-plane/schemas";

/**
 * The control plane's JSON responses, as Schemas the API client decodes them with.
 * Shapes the control plane already owns as Schemas are imported, not copied.
 */
export {
  AnnotationViewConfigSchema,
  AttachmentRefSchema,
  WorkflowDetailViewConfigSchema,
  WorkflowViewSectionIdSchema,
  WorkflowViewTabIdSchema,
  type AnnotationViewConfig,
  type AttachmentRef,
  type WorkflowDetailViewConfig,
  type WorkflowViewSectionId,
  type WorkflowViewTabId,
};

const NullableString = Schema.NullOr(Schema.String);
const NullableNumber = Schema.NullOr(Schema.Number);

const FactoryPayloadFieldSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(["string", "number", "boolean", "enum"]),
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  defaultValue: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  description: Schema.optionalKey(Schema.String),
  required: Schema.optionalKey(Schema.Boolean),
});
export type FactoryPayloadField = typeof FactoryPayloadFieldSchema.Type;

export const QueueRowSchema = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  priority_policy: Schema.String,
  min_concurrency: Schema.Number,
  max_concurrency: Schema.Number,
  cwnd: Schema.Number,
  ssthresh: Schema.Number,
  rtt_ewma_ms: NullableNumber,
  consecutive_failures: Schema.Number,
  last_failure_sig: NullableString,
  spend_cap_millicents: NullableNumber,
  updated_at: Schema.String,
  payloadFields: Schema.optionalKey(Schema.Array(FactoryPayloadFieldSchema)),
});

export const WorkerRowSchema = Schema.Struct({
  worker_id: Schema.String,
  host_slug: Schema.String,
  name: Schema.String,
  status: Schema.String,
  capabilities_json: Schema.String,
  max_concurrency: Schema.Number,
  in_flight: Schema.Number,
  cwnd: Schema.Number,
  rtt_ewma_ms: NullableNumber,
  ram_free_gb: NullableNumber,
  swap_used_mb: NullableNumber,
  disk_free_gb: NullableNumber,
  version: NullableString,
  registered_at: Schema.String,
  last_heartbeat_at: Schema.String,
});

export const FactoryRowSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  output_type: Schema.String,
  stages_json: Schema.String,
  payloadFields: Schema.optionalKey(Schema.Array(FactoryPayloadFieldSchema)),
});
export type FactoryRow = typeof FactoryRowSchema.Type;

const RunRowSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  priority: Schema.String,
  manifest_json: Schema.String,
  timeline_ast_json: NullableString,
  leased_by_worker: NullableString,
  rubric_score: NullableNumber,
  /** The pass mark of the run's factory; only a single run's detail carries it. */
  pass_threshold: Schema.optionalKey(Schema.Number),
  blocker_count: NullableNumber,
  human_verdict: NullableString,
  final_artifact_uri: NullableString,
  final_artifact_sha256: NullableString,
  cost_millicents: Schema.Number,
  attempts: Schema.Number,
  last_error: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
  parent_run_id: NullableString,
  parent_stage_id: NullableString,
  root_run_id: NullableString,
  depth: Schema.Number,
  child_count: Schema.optionalKey(Schema.Number),
});
export type RunRow = typeof RunRowSchema.Type;

const BreadcrumbNodeSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  parent_stage_id: NullableString,
  depth: Schema.Number,
});

export interface ChildWorkflowNode {
  readonly id: string;
  readonly factory_id: string;
  readonly title: string;
  readonly status: string;
  readonly current_stage: string;
  readonly parent_run_id: string | null;
  readonly parent_stage_id: string | null;
  readonly root_run_id: string | null;
  readonly depth: number;
  readonly attempts: number;
  readonly cost_millicents: number;
  readonly rubric_score: number | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly children: ReadonlyArray<ChildWorkflowNode>;
}

const ChildWorkflowNodeSchema: Schema.Codec<ChildWorkflowNode> = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  parent_run_id: NullableString,
  parent_stage_id: NullableString,
  root_run_id: NullableString,
  depth: Schema.Number,
  attempts: Schema.Number,
  cost_millicents: Schema.Number,
  rubric_score: NullableNumber,
  created_at: Schema.String,
  updated_at: Schema.String,
  children: Schema.Array(Schema.suspend((): Schema.Codec<ChildWorkflowNode> => ChildWorkflowNodeSchema)),
});

const RunActivityRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  stage_id: Schema.String,
  activity_name: Schema.String,
  activity_kind: Schema.String,
  attempt: Schema.Number,
  status: Schema.String,
  worker_id: NullableString,
  session_id: NullableString,
  child_run_id: NullableString,
  idempotency_key: NullableString,
  scheduled_at: Schema.String,
  started_at: NullableString,
  completed_at: NullableString,
  duration_ms: NullableNumber,
  input_json: Schema.String,
  output_json: NullableString,
  failure_json: NullableString,
  cost_millicents: Schema.Number,
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type RunActivityRow = typeof RunActivityRowSchema.Type;

const AgentStreamItemRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  session_id: Schema.String,
  stage_id: Schema.String,
  protocol: Schema.String,
  turn_index: Schema.Number,
  item_type: Schema.String,
  status: Schema.String,
  title: Schema.String,
  detail_text: Schema.String,
  payload_json: Schema.String,
  duration_ms: NullableNumber,
  used_tokens: NullableNumber,
  max_tokens: NullableNumber,
  cached_tokens: NullableNumber,
  reasoning_tokens: NullableNumber,
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type AgentStreamItemRow = typeof AgentStreamItemRowSchema.Type;

const WorkflowSignalRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  stage_id: NullableString,
  signal_name: Schema.String,
  deferred_token: Schema.String,
  status: Schema.Literals(["waiting", "delivered", "consumed", "timed_out"]),
  payload_json: Schema.String,
  sender: Schema.String,
  note: NullableString,
  approval_id: NullableString,
  created_at: Schema.String,
  delivered_at: NullableString,
  consumed_at: NullableString,
});
export type WorkflowSignalRow = typeof WorkflowSignalRowSchema.Type;

const AgentMessageRowSchema = Schema.Struct({
  id: Schema.String,
  session_id: Schema.String,
  run_id: Schema.String,
  stage_id: Schema.String,
  turn_index: Schema.Number,
  role: Schema.String,
  mode: Schema.String,
  content_text: Schema.String,
  attachments_json: Schema.String,
  metadata_json: Schema.String,
  created_at: Schema.String,
});
export type AgentMessageRow = typeof AgentMessageRowSchema.Type;

const JournalRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  activity_name: Schema.String,
  idempotency_key: Schema.String,
  status: Schema.String,
  result_json: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type JournalRow = typeof JournalRowSchema.Type;

const RunSpanRowSchema = Schema.Struct({
  id: Schema.String,
  trace_id: Schema.String,
  span_id: Schema.String,
  parent_span_id: NullableString,
  run_id: Schema.String,
  stage_id: Schema.String,
  stage_kind: Schema.String,
  status: Schema.String,
  worker_id: NullableString,
  session_id: NullableString,
  started_at: Schema.String,
  ended_at: NullableString,
  duration_ms: Schema.Number,
  cost_millicents: Schema.Number,
  metadata_json: Schema.String,
});
export type RunSpanRow = typeof RunSpanRowSchema.Type;

export const SessionRowSchema = Schema.Struct({
  session_id: Schema.String,
  run_id: NullableString,
  stage_id: NullableString,
  protocol: Schema.String,
  provider_id: Schema.String,
  native_session_id: Schema.String,
  workspace_path: NullableString,
  parent_session_id: NullableString,
  forked_from_turn: NullableNumber,
  status: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type SessionRow = typeof SessionRowSchema.Type;

export const ApprovalRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  gate_id: Schema.String,
  mode: Schema.String,
  status: Schema.String,
  decision: NullableString,
  reviewer: NullableString,
  note: NullableString,
  created_at: Schema.String,
});
export type ApprovalRow = typeof ApprovalRowSchema.Type;

const ArtifactRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  filename: Schema.String,
  mime_type: Schema.String,
  backend: Schema.String,
  storage_key: Schema.String,
  uri: Schema.String,
  sha256: Schema.String,
  bytes: Schema.Number,
  retention_class: Schema.String,
  created_at: Schema.String,
});
export type ArtifactRow = typeof ArtifactRowSchema.Type;

const FactoryEventRowSchema = Schema.Struct({
  event_id: Schema.String,
  schema_version: Schema.String,
  event_type: Schema.String,
  occurred_at: Schema.String,
  source: Schema.String,
  actor: Schema.String,
  trace_id: NullableString,
  run_id: NullableString,
  factory_id: NullableString,
  queue_id: NullableString,
  stage_id: NullableString,
  worker_id: NullableString,
  session_id: NullableString,
  payload_json: Schema.String,
});
export type FactoryEventRow = typeof FactoryEventRowSchema.Type;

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
  updated_at: Schema.optionalKey(Schema.String),
});
export type BanditArmRow = typeof BanditArmRowSchema.Type;

export const CreateBanditArmResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  arm: BanditArmRowSchema,
  configHash: Schema.String,
});
export type CreateBanditArmResponse = typeof CreateBanditArmResponseSchema.Type;

const ProviderQuotaWeightSchema = Schema.Struct({
  providerId: Schema.String,
  weeklyRemainingPct: Schema.Number,
  expectedRemainingPct: Schema.Number,
  pacingMultiplier: Schema.Number,
  status: Schema.String,
  reason: Schema.String,
});

export const RunEnrichmentRowSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  enricher_id: Schema.String,
  schema_version: Schema.String,
  artifact_sha256: Schema.String,
  transcript_text: NullableString,
  tags_json: Schema.String,
  items_json: Schema.String,
  features_json: Schema.String,
  embedding_model: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type RunEnrichmentRow = typeof RunEnrichmentRowSchema.Type;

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

const ProviderPacingConfigSchema = Schema.Struct({ enabled: Schema.Boolean, reserveFloorPct: Schema.Number });

export const ControlPlaneConfigSnapshotSchema = Schema.Struct({
  enrichment: Schema.Struct({ enabled: Schema.Boolean, autoProbeMedia: Schema.Boolean }),
  spend: Schema.Struct({
    enforced: Schema.Boolean,
    perRunMaxMillicents: NullableNumber,
    dailyUtcMaxMillicents: NullableNumber,
  }),
  providerPacing: ProviderPacingConfigSchema,
  storage: Schema.Struct({ r2Bucket: Schema.String, evictIntermediateAfterRun: Schema.Boolean }),
});

export const DashboardSnapshotDataSchema = Schema.Struct({
  queues: Schema.Array(QueueRowSchema),
  workers: Schema.Array(WorkerRowSchema),
  factories: Schema.Array(FactoryRowSchema),
  alerts: Schema.Array(AlertRowSchema),
  approvals: Schema.Array(ApprovalRowSchema),
  recentRuns: Schema.Array(RunRowSchema),
  totalRuns: Schema.Number,
  analytics: Schema.NullOr(DashboardAnalyticsSchema),
  runtime: Schema.NullOr(RuntimeMetricsSchema),
  config: Schema.NullOr(ControlPlaneConfigSnapshotSchema),
  spendTodayMillicents: Schema.Number,
});
export type DashboardSnapshotData = typeof DashboardSnapshotDataSchema.Type;

export const RunsPageDataSchema = Schema.Struct({
  runs: Schema.Array(RunRowSchema),
  nextCursor: NullableString,
  hasMore: Schema.Boolean,
  totalCount: Schema.Number,
});
export type RunsPageData = typeof RunsPageDataSchema.Type;

export const ResumeRunResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  runId: Schema.optionalKey(Schema.String),
  fromStage: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(NullableString),
  messageId: Schema.optionalKey(NullableString),
});
export type ResumeRunResponse = typeof ResumeRunResponseSchema.Type;

export const WorkflowHierarchyDataSchema = Schema.Struct({
  run: RunRowSchema,
  breadcrumb: Schema.Array(BreadcrumbNodeSchema),
  childrenTree: Schema.Array(ChildWorkflowNodeSchema),
  stagesJson: Schema.String,
  journal: Schema.Array(JournalRowSchema),
  activities: Schema.Array(RunActivityRowSchema),
  activitiesByStage: Schema.Record(Schema.String, Schema.Array(RunActivityRowSchema)),
  spans: Schema.Array(RunSpanRowSchema),
  events: Schema.Array(FactoryEventRowSchema),
  sessions: Schema.Array(SessionRowSchema),
  agentThread: Schema.Array(AgentMessageRowSchema),
  streamItems: Schema.optionalKey(Schema.Array(AgentStreamItemRowSchema)),
  signals: Schema.optionalKey(Schema.Array(WorkflowSignalRowSchema)),
  workflowViewConfig: Schema.optionalKey(WorkflowDetailViewConfigSchema),
  attachments: Schema.Array(ArtifactRowSchema),
  pendingApprovals: Schema.Array(ApprovalRowSchema),
});
export type WorkflowHierarchyData = typeof WorkflowHierarchyDataSchema.Type;

const runDetailFields = {
  run: RunRowSchema,
  childCount: Schema.Number,
  artifacts: Schema.Array(ArtifactRowSchema),
  sessions: Schema.Array(SessionRowSchema),
  spans: Schema.Array(RunSpanRowSchema),
  events: Schema.Array(FactoryEventRowSchema),
  activities: Schema.Array(RunActivityRowSchema),
  messages: Schema.Array(AgentMessageRowSchema),
  viewConfig: AnnotationViewConfigSchema,
};

/** GET /v1/runs/:id: the run detail without its enrichments, which load from their own route. */
export const RunDetailResponseSchema = Schema.Struct(runDetailFields);

export const RunDetailDataSchema = Schema.Struct({
  ...runDetailFields,
  enrichments: Schema.Array(RunEnrichmentRowSchema),
});
export type RunDetailData = typeof RunDetailDataSchema.Type;

export const ProviderPacingSchema = Schema.Struct({
  config: ProviderPacingConfigSchema,
  weights: Schema.Array(ProviderQuotaWeightSchema),
});

export const AnnotationAlignmentSchema = Schema.Struct({
  cohensKappa: Schema.optionalKey(Schema.Number),
  kappa: Schema.optionalKey(Schema.Number),
  agreementRate: Schema.optionalKey(Schema.Number),
  agreementPct: Schema.optionalKey(Schema.Number),
  totalPairs: Schema.optionalKey(Schema.Number),
  sampleCount: Schema.optionalKey(Schema.Number),
  falsePositiveRate: Schema.optionalKey(Schema.Number),
  falseNegativeRate: Schema.optionalKey(Schema.Number),
});

export const BanditsPageDataSchema = Schema.Struct({
  arms: Schema.Array(BanditArmRowSchema),
  factories: Schema.Array(FactoryRowSchema),
  providerPacing: ProviderPacingSchema,
  alignment: AnnotationAlignmentSchema,
});
export type BanditsPageData = typeof BanditsPageDataSchema.Type;

/** POST /v1/schedules/:id/trigger: only "triggered" with runs enqueued anything. */
export const ScheduleTriggerResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  outcome: Schema.optionalKey(Schema.Literals(["triggered", "skipped", "buffered", "duplicate"])),
  createdRunIds: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ScheduleTriggerResponse = typeof ScheduleTriggerResponseSchema.Type;

export const ApiAckResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
  selected: Schema.optionalKey(
    Schema.Struct({
      arm: Schema.optionalKey(Schema.Struct({ slug: Schema.optionalKey(Schema.String) })),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type ApiAckResponse = typeof ApiAckResponseSchema.Type;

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
export type SchedulesListData = typeof SchedulesListDataSchema.Type;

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
});
export type ProviderCredentialView = typeof ProviderCredentialViewSchema.Type;

const WebhookFilterRuleViewSchema = Schema.Struct({
  path: Schema.String,
  op: Schema.Literals(["eq", "neq", "in", "contains", "exists"]),
  value: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Array(Schema.String)])),
});
export type WebhookFilterRuleView = typeof WebhookFilterRuleViewSchema.Type;

export const WebhookTriggerViewSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factoryId: Schema.String,
  queueId: Schema.String,
  armId: Schema.String,
  secretHint: Schema.String,
  signatureHeader: Schema.String,
  idempotencyHeader: Schema.String,
  filterRules: Schema.Array(WebhookFilterRuleViewSchema),
  enabled: Schema.Boolean,
  totalDeliveries: Schema.Number,
  matchedDeliveries: Schema.Number,
  lastDeliveryAt: NullableString,
  ingestPath: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type WebhookTriggerView = typeof WebhookTriggerViewSchema.Type;

export const BenchmarkSuiteSummarySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  factory_id: Schema.String,
  description: Schema.String,
  baseline_arm_id: NullableString,
  caseCount: Schema.Number,
  runCount: Schema.Number,
  lastWinnerArmId: NullableString,
  created_at: Schema.String,
  updated_at: Schema.String,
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

const BenchmarkCellViewSchema = Schema.Struct({
  caseId: Schema.String,
  caseTitle: Schema.String,
  armId: Schema.String,
  armSlug: Schema.String,
  rubricScore: Schema.Number,
  passed: Schema.Boolean,
  costMillicents: Schema.Number,
  durationMs: Schema.Number,
  notes: Schema.optionalKey(Schema.String),
});

const BenchmarkArmSummaryViewSchema = Schema.Struct({
  armId: Schema.String,
  armSlug: Schema.String,
  caseCount: Schema.Number,
  avgScore: Schema.Number,
  deltaVsBaseline: Schema.Number,
  passRate: Schema.Number,
  totalCostMillicents: Schema.Number,
  avgDurationMs: Schema.Number,
  isBaseline: Schema.Boolean,
  isWinner: Schema.Boolean,
});

const BenchmarkMatrixViewSchema = Schema.Struct({
  baselineArmId: NullableString,
  winnerArmId: NullableString,
  armSummaries: Schema.Array(BenchmarkArmSummaryViewSchema),
  cells: Schema.Array(BenchmarkCellViewSchema),
});

export const BenchmarkSuiteDetailViewSchema = Schema.Struct({
  suite: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    factory_id: Schema.String,
    description: Schema.String,
    baseline_arm_id: NullableString,
    created_at: Schema.String,
    updated_at: Schema.String,
  }),
  cases: Schema.Array(BenchmarkCaseViewSchema),
  runs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      armIds: Schema.Array(Schema.String),
      winnerArmId: NullableString,
      startedAt: Schema.String,
      completedAt: Schema.String,
      matrix: BenchmarkMatrixViewSchema,
    }),
  ),
});
export type BenchmarkSuiteDetailView = typeof BenchmarkSuiteDetailViewSchema.Type;

export const EventsPageSchema = Schema.Struct({
  events: Schema.Array(FactoryEventRowSchema),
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
export type ProviderResponse = typeof ProviderResponseSchema.Type;

export const ProviderOAuthFlowResponseSchema = Schema.Struct({ flow: ProviderOAuthFlowViewSchema });
export type ProviderOAuthFlowResponse = typeof ProviderOAuthFlowResponseSchema.Type;

export const WebhookResponseSchema = Schema.Struct({ trigger: WebhookTriggerViewSchema });
export type WebhookResponse = typeof WebhookResponseSchema.Type;

/** POST /v1/webhooks: the signing secret is shown once, here, and never again. */
export const WebhookCreatedSchema = Schema.Struct({ trigger: WebhookTriggerViewSchema, signingSecretOnce: Schema.String });
export type WebhookCreated = typeof WebhookCreatedSchema.Type;

export const WebhookTestResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  status: Schema.String,
  runId: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
export type WebhookTestResult = typeof WebhookTestResultSchema.Type;

const BenchmarkSuiteRefSchema = Schema.Struct({ id: Schema.String, name: Schema.String });

export const BenchmarkSuiteCreatedSchema = Schema.Struct({ suite: BenchmarkSuiteRefSchema });
export type BenchmarkSuiteCreated = typeof BenchmarkSuiteCreatedSchema.Type;

export const BenchmarkCaseAddedSchema = Schema.Struct({
  ok: Schema.Boolean,
  suite: BenchmarkSuiteRefSchema,
  createdNew: Schema.Boolean,
});
export type BenchmarkCaseAdded = typeof BenchmarkCaseAddedSchema.Type;

export const BenchmarkRunResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  runId: Schema.String,
  matrix: BenchmarkMatrixViewSchema,
});
export type BenchmarkRunResult = typeof BenchmarkRunResultSchema.Type;

export const BenchmarkPromoteResultSchema = Schema.Struct({
  ok: Schema.Boolean,
  promoted: Schema.Boolean,
  armId: Schema.String,
});
export type BenchmarkPromoteResult = typeof BenchmarkPromoteResultSchema.Type;

export interface AttachmentUploaded {
  readonly ok: true;
  readonly attachment: AttachmentRef;
}
