/**
 * What a run is and what hangs on it, as the control plane serves it: the columns of this domain's tables. Effect only,
 * so a client can read the answers with it. run-row-schemas.test.ts holds each one to its table, because a column that
 * is not named here does not leave the control plane. A column takes any text unless the database only ever held a
 * fixed list, so that no old row makes a page fail. The identifier is its name in the API reference.
 */
import { Schema } from "effect";

const NullableText = Schema.NullOr(Schema.String);
const NullableNumber = Schema.NullOr(Schema.Finite);

export const FactoryRunRowSchema = Schema.Struct({
  id: Schema.String,
  factory_id: Schema.String,
  queue_id: Schema.String,
  arm_id: Schema.String,
  title: Schema.String,
  status: Schema.String,
  current_stage: Schema.String,
  priority: Schema.String,
  input_sha256: Schema.String,
  manifest_json: Schema.String,
  timeline_ast_json: NullableText,
  leased_by_worker: NullableText,
  lease_expires_at: NullableText,
  rubric_score: NullableNumber,
  blocker_count: NullableNumber,
  human_verdict: NullableText,
  final_artifact_uri: NullableText,
  final_artifact_sha256: NullableText,
  cost_millicents: Schema.Finite,
  attempts: Schema.Finite,
  last_error: NullableText,
  created_at: Schema.String,
  updated_at: Schema.String,
  published_at: NullableText,
  parent_run_id: NullableText,
  parent_stage_id: NullableText,
  root_run_id: NullableText,
  depth: Schema.Finite,
  /** A queued run is not claimed before this; null when it may be at once. */
  not_before: NullableText,
  parent_close_policy: NullableText,
  execution_timeout_sec: NullableNumber,
  /** JSON list of the capabilities a typed workflow's next step needs; null when it asks for none. */
  required_capabilities: NullableText,
  /** What the run counts for its arm, from 0 to 1; null while it is no trial of it. */
  arm_reward: NullableNumber,
  /** When retention deleted what the run had finished; such a run cannot go on from where it was. */
  history_pruned_at: NullableText,
}).annotate({ identifier: "FactoryRunRow" });

export const FactoryEventRowSchema = Schema.Struct({
  event_id: Schema.String,
  schema_version: Schema.String,
  event_type: Schema.String,
  occurred_at: Schema.String,
  source: Schema.String,
  actor: Schema.String,
  trace_id: NullableText,
  run_id: NullableText,
  factory_id: NullableText,
  queue_id: NullableText,
  stage_id: NullableText,
  worker_id: NullableText,
  session_id: NullableText,
  payload_json: Schema.String,
}).annotate({ identifier: "FactoryEventRow" });

/** How many events of each type the log holds. */
export const EventCountsSchema = Schema.Array(Schema.Struct({ event_type: Schema.String, cnt: Schema.Finite }));

export const RunEnrichmentSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  enricher_id: Schema.String,
  schema_version: Schema.String,
  artifact_sha256: Schema.String,
  transcript_text: NullableText,
  tags_json: Schema.String,
  items_json: Schema.String,
  features_json: Schema.String,
  /** Old rows may hold an embedding. Nothing reads or writes it. */
  embedding_model: NullableText,
  embedding_json: NullableText,
  created_at: Schema.String,
  updated_at: Schema.String,
}).annotate({ identifier: "RunEnrichment" });

/** One entry of a run's journal. The columns from `kind` on are set only on a named entry of a typed workflow. */
export const JournalEntrySchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  activity_name: Schema.String,
  idempotency_key: Schema.String,
  status: Schema.String,
  result_json: NullableText,
  wake_at: NullableText,
  created_at: Schema.String,
  updated_at: Schema.String,
  kind: Schema.NullOr(Schema.Literals(["step", "eval", "review", "timer", "signal", "child"])),
  started_seq: NullableNumber,
  finished_seq: NullableNumber,
  started_at: NullableText,
  finished_at: NullableText,
  attempt: NullableNumber,
  worker_id: NullableText,
  duration_ms: NullableNumber,
  cost_millicents: NullableNumber,
  score: NullableNumber,
  blockers: NullableNumber,
  artifact_json: NullableText,
  agents_json: NullableText,
  child_run_id: NullableText,
  wait_json: NullableText,
  awaited: NullableNumber,
}).annotate({ identifier: "JournalEntry" });

/** A review a run waits at, or waited at. */
export const ApprovalGateSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  gate_id: Schema.String,
  mode: Schema.String,
  status: Schema.String,
  decision: NullableText,
  reviewer: NullableText,
  note: NullableText,
  rewind_to_stage: NullableText,
  created_at: Schema.String,
  resolved_at: NullableText,
  /** What the reviewer said with the decision, as an annotation. */
  annotation_id: NullableText,
}).annotate({ identifier: "ApprovalGate" });

export const WorkflowSignalSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  stage_id: NullableText,
  signal_name: Schema.String,
  status: Schema.Literals(["waiting", "delivered", "consumed", "refused", "timed_out"]),
  payload_json: Schema.String,
  sender: Schema.String,
  note: NullableText,
  approval_id: NullableText,
  created_at: Schema.String,
  delivered_at: NullableText,
  consumed_at: NullableText,
  /** The sender's id for this send; a repeat with the same id returns the first signal. */
  request_id: NullableText,
}).annotate({ identifier: "WorkflowSignal" });

/** One attempt of an activity: an agent turn, a plain activity, or a child workflow, which `child_run_id` names. */
export const RunActivitySchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  stage_id: Schema.String,
  activity_name: Schema.String,
  activity_kind: Schema.String,
  attempt: Schema.Finite,
  status: Schema.String,
  worker_id: NullableText,
  session_id: NullableText,
  child_run_id: NullableText,
  idempotency_key: NullableText,
  scheduled_at: Schema.String,
  started_at: NullableText,
  completed_at: NullableText,
  duration_ms: NullableNumber,
  input_json: Schema.String,
  output_json: NullableText,
  failure_json: NullableText,
  cost_millicents: Schema.Finite,
  created_at: Schema.String,
  updated_at: Schema.String,
}).annotate({ identifier: "RunActivity" });

export const RunMetricSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  arm_id: Schema.String,
  metric_key: Schema.String,
  value: Schema.Finite,
  unit: Schema.String,
  source: Schema.String,
  observed_at: Schema.String,
  lag_hours: NullableNumber,
  tags_json: Schema.String,
}).annotate({ identifier: "RunMetric" });

/** What a run made in another system. It is found there by its system, kind and id. */
export const ExternalRefSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  factory_id: Schema.String,
  /** The step that made it. Null when a person did. */
  step_name: NullableText,
  system: Schema.String,
  kind: Schema.String,
  external_id: Schema.String,
  url: NullableText,
  published_at: Schema.String,
  /** When a rewind set it aside. Null while it stands. */
  superseded_at: NullableText,
  created_at: Schema.String,
}).annotate({ identifier: "ExternalRef" });

/** A file on record. `retention_class` is `final` for what a step published and `attachment` for what a person uploaded. */
export const RunArtifactSchema = Schema.Struct({
  id: Schema.String,
  run_id: Schema.String,
  filename: Schema.String,
  mime_type: Schema.String,
  backend: Schema.String,
  storage_key: Schema.String,
  uri: Schema.String,
  sha256: Schema.String,
  bytes: Schema.Finite,
  retention_class: Schema.String,
  created_at: Schema.String,
}).annotate({ identifier: "RunArtifact" });

export const RunSpanSchema = Schema.Struct({
  id: Schema.String,
  trace_id: Schema.String,
  span_id: Schema.String,
  parent_span_id: NullableText,
  run_id: Schema.String,
  stage_id: Schema.String,
  stage_kind: Schema.String,
  status: Schema.String,
  worker_id: NullableText,
  session_id: NullableText,
  started_at: Schema.String,
  ended_at: NullableText,
  duration_ms: Schema.Finite,
  cost_millicents: Schema.Finite,
  metadata_json: Schema.String,
}).annotate({ identifier: "RunSpan" });

/** An artifact attached to a resume or an agent turn, as its message's attachments_json stores it. */
export const AttachmentRefSchema = Schema.Struct({
  artifactId: Schema.String,
  mimeType: Schema.String,
  filename: Schema.String,
  mediaUrl: Schema.String,
  bytes: Schema.Finite,
  sha256: Schema.String,
}).annotate({ identifier: "AttachmentRef" });
export type AttachmentRef = typeof AttachmentRefSchema.Type;

const OtlpAttributesSchema = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    value: Schema.Union([Schema.Struct({ stringValue: Schema.String }), Schema.Struct({ intValue: Schema.Finite })]),
  }),
);

/** A run's spans as an OpenTelemetry (OTLP) JSON trace export. */
export const OtlpExportSchema = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({
      resource: Schema.Struct({ attributes: OtlpAttributesSchema }),
      scopeSpans: Schema.Array(
        Schema.Struct({
          scope: Schema.Struct({ name: Schema.String, version: Schema.String }),
          spans: Schema.Array(
            Schema.Struct({
              traceId: Schema.String,
              spanId: Schema.String,
              parentSpanId: Schema.optionalKey(Schema.String),
              name: Schema.String,
              startTimeUnixNano: Schema.String,
              endTimeUnixNano: Schema.String,
              status: Schema.Struct({ code: Schema.Finite }),
              attributes: OtlpAttributesSchema,
            }),
          ),
        }),
      ),
    }),
  ),
}).annotate({ identifier: "OtlpExport" });
export type OtlpExport = typeof OtlpExportSchema.Type;
