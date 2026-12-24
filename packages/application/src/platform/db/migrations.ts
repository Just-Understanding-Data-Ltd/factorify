import { Effect, Schema } from "effect";
import { FACTORY_STOPS_DDL, SUPERVISORS_DDL } from "@domains/factories";
import { PLACE_SQL, retireStageRuns, RUN_CLOSINGS_DDL, TERMINAL_RUN_STATUSES } from "@domains/factory-runs";
import { STEP_USAGE_DDL } from "@domains/spend";
import { attempt, type ControlPlaneError, inTransaction } from "@factorify/runtime";
import type { SqliteDb } from "./sqlite";

const DDL = `
CREATE TABLE IF NOT EXISTS queues (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'intake',
  status TEXT NOT NULL DEFAULT 'active',
  priority_policy TEXT NOT NULL DEFAULT 'weighted-priority',
  min_concurrency INTEGER NOT NULL DEFAULT 1,
  max_concurrency INTEGER NOT NULL DEFAULT 3,
  cwnd INTEGER NOT NULL DEFAULT 1,
  ssthresh INTEGER NOT NULL DEFAULT 3,
  rtt_ewma_ms REAL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_failure_sig TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT PRIMARY KEY,
  host_slug TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  capabilities_json TEXT NOT NULL,
  max_concurrency INTEGER NOT NULL DEFAULT 2,
  in_flight INTEGER NOT NULL DEFAULT 0,
  cwnd INTEGER NOT NULL DEFAULT 1,
  rtt_ewma_ms REAL,
  ram_free_gb REAL,
  swap_used_mb REAL,
  disk_free_gb REAL,
  version TEXT,
  registered_at TEXT NOT NULL,
  last_heartbeat_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS factories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  output_type TEXT NOT NULL,
  default_rubric_id TEXT NOT NULL,
  approval_mode TEXT NOT NULL DEFAULT 'needs_human_approve',
  auto_approve_min_score REAL DEFAULT 88,
  plugin_id TEXT NOT NULL DEFAULT 'core',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS factory_runs (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  queue_id TEXT NOT NULL,
  arm_id TEXT NOT NULL DEFAULT 'default',
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  current_stage TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal',
  input_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  timeline_ast_json TEXT,
  leased_by_worker TEXT,
  lease_expires_at TEXT,
  rubric_score REAL,
  blocker_count INTEGER DEFAULT 0,
  human_verdict TEXT,
  final_artifact_uri TEXT,
  final_artifact_sha256 TEXT,
  cost_millicents INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_queue_status ON factory_runs(queue_id, status);
CREATE INDEX IF NOT EXISTS idx_runs_input_sha ON factory_runs(factory_id, input_sha256);

CREATE TABLE IF NOT EXISTS workflow_journal (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  activity_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  result_json TEXT,
  wake_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approval_gates (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  gate_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  deferred_token TEXT NOT NULL,
  decision TEXT,
  reviewer TEXT,
  note TEXT,
  rewind_to_stage TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approval_gates(status, created_at DESC);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  backend TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  uri TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  retention_class TEXT NOT NULL DEFAULT 'final',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  from_address TEXT NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alerts_dedupe ON alerts(dedupe_key, created_at DESC);

CREATE TABLE IF NOT EXISTS run_metrics (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  arm_id TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT NOT NULL,
  source TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  lag_hours REAL,
  tags_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_metrics_run ON run_metrics(run_id, metric_key);
CREATE INDEX IF NOT EXISTS idx_metrics_factory ON run_metrics(factory_id, metric_key);

CREATE TABLE IF NOT EXISTS rubrics (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  pass_threshold REAL NOT NULL DEFAULT 85,
  criteria_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  rubric_id TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  overall_score REAL NOT NULL,
  passed INTEGER NOT NULL,
  blocker_ids_json TEXT NOT NULL DEFAULT '[]',
  criteria_json TEXT NOT NULL DEFAULT '[]',
  judge_model TEXT NOT NULL,
  artifact_sha256 TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evals_run ON eval_results(run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS annotations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  verdict TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  note TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  ai_passed INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_annotations_run ON annotations(run_id, created_at DESC);

CREATE TABLE IF NOT EXISTS annotation_views (
  factory_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_comparisons (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  a_run_id TEXT NOT NULL,
  b_run_id TEXT NOT NULL,
  better TEXT,
  reviewer TEXT,
  answered_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comparisons_b ON run_comparisons(b_run_id);
CREATE INDEX IF NOT EXISTS idx_comparisons_factory ON run_comparisons(factory_id);

CREATE TABLE IF NOT EXISTS bandit_arms (
  id TEXT PRIMARY KEY,
  factory_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  parent_arm_id TEXT,
  optimizer TEXT,
  config_json TEXT NOT NULL,
  trials INTEGER NOT NULL DEFAULT 0,
  successes INTEGER NOT NULL DEFAULT 0,
  reward_sum REAL NOT NULL DEFAULT 0,
  total_cost_millicents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_arms_factory ON bandit_arms(factory_id, status);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  protocol TEXT NOT NULL,
  account_email TEXT NOT NULL,
  host_slug TEXT NOT NULL,
  default_model TEXT NOT NULL,
  five_hour_remaining_pct REAL,
  weekly_remaining_pct REAL,
  resets_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  session_id TEXT PRIMARY KEY,
  run_id TEXT,
  stage_id TEXT,
  protocol TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  workspace_path TEXT,
  parent_session_id TEXT,
  forked_from_turn INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_run ON agent_sessions(run_id);

CREATE TABLE IF NOT EXISTS agent_threads (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT,
  stage_id TEXT,
  turn_index INTEGER NOT NULL,
  event_tag TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_session ON agent_threads(session_id, turn_index);

CREATE TABLE IF NOT EXISTS spend_entries (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  queue_id TEXT,
  factory_id TEXT,
  provider_id TEXT NOT NULL,
  cost_kind TEXT NOT NULL,
  millicents INTEGER NOT NULL,
  units_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spend_created ON spend_entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_spend_run ON spend_entries(run_id);
CREATE INDEX IF NOT EXISTS idx_spend_factory ON spend_entries(factory_id, created_at);

CREATE INDEX IF NOT EXISTS idx_runs_keyset ON factory_runs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_runs_fac_status_keyset ON factory_runs(factory_id, status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_runs_stage_keyset ON factory_runs(current_stage, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_journal_due_clocks ON workflow_journal(status, wake_at ASC);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_keyset ON audit_log(created_at DESC, id DESC);
CREATE TRIGGER IF NOT EXISTS trg_audit_no_update
  BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete
  BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is immutable'); END;

CREATE TABLE IF NOT EXISTS run_spans (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  run_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  stage_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  worker_id TEXT,
  session_id TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  cost_millicents INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_spans_run ON run_spans(run_id, started_at ASC);

CREATE TABLE IF NOT EXISTS run_external_refs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  step_name TEXT,
  system TEXT NOT NULL,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url TEXT,
  published_at TEXT NOT NULL,
  superseded_at TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_external_refs_identity ON run_external_refs(system, kind, external_id);
CREATE INDEX IF NOT EXISTS idx_external_refs_run ON run_external_refs(run_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_refs_factory ON run_external_refs(factory_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_external_refs_system ON run_external_refs(system, published_at DESC);

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  id TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL,
  in_flight INTEGER NOT NULL,
  cwnd INTEGER NOT NULL,
  ram_free_gb REAL,
  swap_used_mb REAL,
  disk_free_gb REAL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worker_hb ON worker_heartbeats(worker_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_runs_lease ON factory_runs(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_runs_status_keyset ON factory_runs(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_runs_fac_keyset ON factory_runs(factory_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_hb_recorded ON worker_heartbeats(recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_run ON workflow_journal(run_id, created_at ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_pending_unique
  ON approval_gates(run_id, gate_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS factory_events (
  event_id TEXT PRIMARY KEY,
  schema_version TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  source TEXT NOT NULL,
  actor TEXT NOT NULL,
  trace_id TEXT,
  run_id TEXT,
  factory_id TEXT,
  queue_id TEXT,
  stage_id TEXT,
  worker_id TEXT,
  session_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_keyset ON factory_events(occurred_at DESC, event_id DESC);
CREATE INDEX IF NOT EXISTS idx_events_run ON factory_events(run_id, occurred_at ASC);
CREATE INDEX IF NOT EXISTS idx_events_type ON factory_events(event_type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_factory ON factory_events(factory_id, occurred_at DESC);
CREATE TRIGGER IF NOT EXISTS trg_events_no_update
  BEFORE UPDATE ON factory_events
  BEGIN SELECT RAISE(ABORT, 'factory_events is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_events_no_delete
  BEFORE DELETE ON factory_events
  BEGIN SELECT RAISE(ABORT, 'factory_events is immutable'); END;

CREATE TABLE IF NOT EXISTS run_enrichments (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  enricher_id TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT '1.0.0',
  artifact_sha256 TEXT NOT NULL DEFAULT '',
  transcript_text TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  items_json TEXT NOT NULL DEFAULT '[]',
  features_json TEXT NOT NULL DEFAULT '{}',
  embedding_model TEXT,
  embedding_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, enricher_id, artifact_sha256, schema_version)
);
CREATE INDEX IF NOT EXISTS idx_enrichments_run ON run_enrichments(run_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS run_activities (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  activity_name TEXT NOT NULL,
  activity_kind TEXT NOT NULL DEFAULT 'activity',
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'scheduled',
  worker_id TEXT,
  session_id TEXT,
  child_run_id TEXT,
  idempotency_key TEXT,
  scheduled_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  duration_ms INTEGER,
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT,
  failure_json TEXT,
  cost_millicents INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activities_run_stage
  ON run_activities(run_id, stage_id, attempt ASC, scheduled_at ASC);
CREATE INDEX IF NOT EXISTS idx_activities_child
  ON run_activities(child_run_id) WHERE child_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activities_run_status
  ON run_activities(run_id, status);

CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'normal',
  content_text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_run
  ON agent_messages(run_id, stage_id, turn_index ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_agent_messages_session
  ON agent_messages(session_id, turn_index ASC, created_at ASC);

CREATE TABLE IF NOT EXISTS agent_stream_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'claude-agent-rpc',
  turn_index INTEGER NOT NULL DEFAULT 0,
  item_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  title TEXT NOT NULL DEFAULT '',
  detail_text TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  duration_ms INTEGER,
  used_tokens INTEGER,
  max_tokens INTEGER,
  cached_tokens INTEGER,
  reasoning_tokens INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stream_items_run
  ON agent_stream_items(run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_stream_items_session
  ON agent_stream_items(session_id, created_at ASC);
-- A trigger, as attempts end in many places and the runs' own domain does not know the agents' tables.
CREATE TRIGGER IF NOT EXISTS trg_runs_cut_answers_short
  AFTER UPDATE OF status ON factory_runs
  WHEN OLD.status = 'running' AND NEW.status <> 'running'
  BEGIN
    UPDATE agent_stream_items
      SET status = 'failed', updated_at = NEW.updated_at,
        detail_text = detail_text || iif(detail_text = '', '', char(10, 10)) || 'Cut short: the attempt ended first.'
      WHERE run_id = NEW.id AND status = 'inProgress';
    -- Their time stays: an operator goes on with the session that was used last.
    UPDATE agent_sessions SET status = 'paused' WHERE run_id = NEW.id AND status = 'active';
  END;

CREATE TABLE IF NOT EXISTS provider_quotas (
  provider_id TEXT PRIMARY KEY,
  weekly_remaining_pct REAL NOT NULL,
  window_remaining_pct REAL,
  weekly_reset_at TEXT NOT NULL,
  reserve_floor_pct REAL NOT NULL DEFAULT 5,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_signals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  stage_id TEXT,
  signal_name TEXT NOT NULL,
  deferred_token TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  payload_json TEXT NOT NULL DEFAULT '{}',
  sender TEXT NOT NULL DEFAULT 'operator',
  note TEXT,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_signals_run
  ON workflow_signals(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_signals_pending
  ON workflow_signals(run_id, signal_name, status);

CREATE TABLE IF NOT EXISTS workflow_views (
  factory_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  queue_id TEXT NOT NULL DEFAULT 'default',
  arm_id TEXT NOT NULL DEFAULT 'default',
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  status TEXT NOT NULL DEFAULT 'active',
  overlap_policy TEXT NOT NULL DEFAULT 'skip',
  batch_size INTEGER NOT NULL DEFAULT 1,
  priority TEXT NOT NULL DEFAULT 'normal',
  payload_json TEXT NOT NULL DEFAULT '{}',
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  last_run_id TEXT,
  total_runs INTEGER NOT NULL DEFAULT 0,
  skipped_runs INTEGER NOT NULL DEFAULT 0,
  buffered_pending INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_schedules_due
  ON workflow_schedules(status, next_run_at ASC);

CREATE TABLE IF NOT EXISTS provider_credentials (
  provider_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  auth_mode TEXT NOT NULL DEFAULT 'oauth',
  encrypted_api_key TEXT,
  key_hint TEXT,
  binary_path TEXT,
  home_path TEXT,
  base_url TEXT,
  default_model TEXT,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  oauth_status TEXT NOT NULL DEFAULT 'unknown',
  oauth_account TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_oauth_flows (
  flow_id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  auth_method TEXT NOT NULL DEFAULT 'oauth',
  sign_in_url TEXT,
  user_code TEXT,
  submitted_code TEXT,
  worker_id TEXT,
  detail_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_provider_oauth_flows_provider
  ON provider_oauth_flows(provider_id, created_at DESC);

CREATE TABLE IF NOT EXISTS webhook_triggers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  queue_id TEXT NOT NULL DEFAULT 'default',
  arm_id TEXT NOT NULL DEFAULT 'auto',
  encrypted_secret TEXT NOT NULL,
  secret_hint TEXT NOT NULL,
  signature_header TEXT NOT NULL DEFAULT 'x-factorify-signature',
  idempotency_header TEXT NOT NULL DEFAULT 'x-delivery-id',
  filter_rules_json TEXT NOT NULL DEFAULT '[]',
  payload_map_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  total_deliveries INTEGER NOT NULL DEFAULT 0,
  matched_deliveries INTEGER NOT NULL DEFAULT 0,
  last_delivery_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  status TEXT NOT NULL,
  enqueued_run_id TEXT,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_deliveries_dedupe
  ON webhook_deliveries(trigger_id, delivery_key);

CREATE TABLE IF NOT EXISTS benchmark_suites (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  baseline_arm_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS benchmark_cases (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  title TEXT NOT NULL,
  input_payload_json TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  expected_verdict TEXT,
  baseline_score REAL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_benchmark_cases_unique_run
  ON benchmark_cases(suite_id, source_run_id);

CREATE TABLE IF NOT EXISTS benchmark_runs (
  id TEXT PRIMARY KEY,
  suite_id TEXT NOT NULL,
  status TEXT NOT NULL,
  arm_ids_json TEXT NOT NULL,
  results_json TEXT NOT NULL,
  winner_arm_id TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_benchmark_runs_suite
  ON benchmark_runs(suite_id, started_at DESC);
`;

/**
 * parent_close_policy: what a child run does when its parent closes first (null: spawned before policies, request_cancel).
 * execution_timeout_sec: the run's opt-in execution timeout, counted from creation or its latest reset (null: none).
 */
const FACTORY_RUNS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["parent_run_id", "TEXT"],
  ["parent_stage_id", "TEXT"],
  ["root_run_id", "TEXT"],
  ["depth", "INTEGER NOT NULL DEFAULT 0"],
  ["not_before", "TEXT"],
  ["parent_close_policy", "TEXT"],
  ["execution_timeout_sec", "INTEGER"],
  ["required_capabilities", "TEXT"],
  ["arm_reward", "REAL"],
];

const QUEUES_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["spend_cap_millicents", "INTEGER"],
  // What an adaptive queue's limit (cwnd) goes by: see packages/domains/queues.
  ["healthy_streak", "INTEGER NOT NULL DEFAULT 0"],
  ["shrunk_at", "TEXT"],
  ["last_signal", "TEXT"],
];

const FACTORIES_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["payload_schema_json", "TEXT NOT NULL DEFAULT '[]'"],
  ["workflow_name", "TEXT"],
  ["workflow_version", "INTEGER"],
  ["agents_json", "TEXT NOT NULL DEFAULT '[]'"],
  // Null for a factory that did not opt in: its reward is its score, and nothing proposes changes to it.
  ["reward_json", "TEXT"],
  ["improve_json", "TEXT"],
  ["supervisor_json", "TEXT"],
  ["unit_name", "TEXT"],
  // Null while a person chose nothing, so that the vertical's rule counts.
  ["chosen_approval_mode", "TEXT"],
  ["chosen_auto_approve_min_score", "REAL"],
];

/** An alert from before some only told a person something waits for them. */
const ALERTS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["factory_id", "TEXT"],
  ["run_id", "TEXT"],
  ["needs_you", "INTEGER NOT NULL DEFAULT 1"],
];

/** Where a proposed arm came from, as ArmProposalSchema JSON; null for every other arm. */
const BANDIT_ARMS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [["proposal_json", "TEXT"]];

const WORKERS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["workflows_json", "TEXT NOT NULL DEFAULT '[]'"],
  // Null until the worker reports one.
  ["load_json", "TEXT"],
  // Null for a worker that does not say which process it is.
  ["instance_id", "TEXT"],
];

/** What a row says when it is one named entry of a typed workflow; all null on every other row. */
const WORKFLOW_JOURNAL_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["kind", "TEXT"],
  ["started_seq", "INTEGER"],
  ["finished_seq", "INTEGER"],
  ["started_at", "TEXT"],
  ["finished_at", "TEXT"],
  ["attempt", "INTEGER"],
  ["worker_id", "TEXT"],
  ["duration_ms", "REAL"],
  ["cost_millicents", "INTEGER"],
  ["score", "REAL"],
  ["blockers", "INTEGER"],
  ["artifact_json", "TEXT"],
  ["agents_json", "TEXT"],
  ["child_run_id", "TEXT"],
  ["wait_json", "TEXT"],
  ["awaited", "INTEGER"],
];

/**
 * review: the review it was given at. data_json: what that review's page asked for besides the verdict.
 * comparison_id: the comparison with another run it was given in.
 */
const ANNOTATIONS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["review", "TEXT"],
  ["data_json", "TEXT NOT NULL DEFAULT '{}'"],
  ["comparison_id", "TEXT"],
];

/** annotation_id: what the reviewer said with the decision. */
const APPROVAL_GATES_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [["annotation_id", "TEXT"]];

/** plugin_config_json: the review settings the vertical last supplied (what a reload follows and Reset restores). */
const ANNOTATION_VIEWS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [["plugin_config_json", "TEXT"]];

const PROVIDER_CREDENTIALS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["models_json", "TEXT"],
  ["models_reported_at", "TEXT"],
  ["models_worker_id", "TEXT"],
  ["limits_json", "TEXT"],
  ["limits_reported_at", "TEXT"],
];

const WEBHOOK_DELIVERIES_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [["signed_sha256", "TEXT"]];

/** request_id: a sender's id for one send, so a retried send is answered with the first signal. */
const WORKFLOW_SIGNALS_EXTRA_COLUMNS: ReadonlyArray<readonly [string, string]> = [["request_id", "TEXT"]];

/** Named operator and worker tokens; only a token's hash is stored. */
const SERVICE_ACCOUNTS_DDL = `
CREATE TABLE IF NOT EXISTS service_accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  token_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_accounts_token ON service_accounts(token_sha256);
`;

const POST_MIGRATION_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_runs_parent ON factory_runs(parent_run_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_runs_root ON factory_runs(root_run_id, depth ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_runs_id_nocase ON factory_runs(id COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_artifacts_place ON artifacts(${PLACE_SQL});
CREATE INDEX IF NOT EXISTS idx_runs_claimable ON factory_runs(status, not_before);
CREATE INDEX IF NOT EXISTS idx_runs_title ON factory_runs(factory_id, title);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_signals_request
  ON workflow_signals(run_id, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_annotations_factory ON annotations(factory_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_annotations_created ON annotations(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_signed ON webhook_deliveries(trigger_id, signed_sha256);
`;

/** Indexes of older databases that no query uses, or that repeat the start of another. Every write kept them up to date. */
const DROP_NEEDLESS_INDEXES = `
DROP INDEX IF EXISTS idx_runs_factory;
DROP INDEX IF EXISTS idx_comparisons_a;
DROP INDEX IF EXISTS idx_sessions_native;
DROP INDEX IF EXISTS idx_enrichments_factory;
DROP INDEX IF EXISTS idx_approvals_pending_run;
`;

const decodeTableColumns = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })));

const columnsOf = (db: SqliteDb, tableName: string): ReadonlySet<string> =>
  new Set(decodeTableColumns(db.raw.prepare(`PRAGMA table_info(${tableName})`).all()).map((c) => c.name));

/** Every column that the database has, as `table.column`. */
export const readAllColumns = (db: SqliteDb): Effect.Effect<ReadonlySet<string>, ControlPlaneError> =>
  attempt("read which columns there are", () => {
    const columns = db.raw.prepare(
      `SELECT t.name || '.' || c.name AS name FROM sqlite_schema t JOIN pragma_table_info(t.name) c WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'`,
    );
    return new Set(decodeTableColumns(columns.all()).map(({ name }) => name));
  });

const ensureColumns = (
  db: SqliteDb,
  tableName: string,
  columns: ReadonlyArray<readonly [string, string]>,
): Effect.Effect<void, ControlPlaneError> =>
  inTransaction(db.orm, () => {
    const existing = columnsOf(db, tableName);
    for (const [col, def] of columns) {
      if (!existing.has(col)) {
        db.raw.exec(`ALTER TABLE ${tableName} ADD COLUMN ${col} ${def}`);
      }
    }
  });

/**
 * Runs whose history was deleted before that was noted with them. The column comes in the same
 * transaction: whether it is there says whether this has been done.
 */
const notePrunedRuns = (db: SqliteDb): Effect.Effect<void, ControlPlaneError> =>
  inTransaction(db.orm, () => {
    if (columnsOf(db, "factory_runs").has("history_pruned_at")) return;
    db.raw.exec(`ALTER TABLE factory_runs ADD COLUMN history_pruned_at TEXT;
      UPDATE factory_runs SET history_pruned_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE attempts > 0 AND status IN (${TERMINAL_RUN_STATUSES.map((status) => `'${status}'`).join()})
          AND id NOT IN (SELECT run_id FROM run_activities) AND id NOT IN (SELECT run_id FROM workflow_journal)`);
  });

/**
 * Factories were once lists of JSON stages, in the column stages_json. Their open runs end, for
 * nothing carries them out, and the column goes in the same transaction: whether it is there says
 * whether this has been done.
 */
const removeStages = (db: SqliteDb): Effect.Effect<void, ControlPlaneError> =>
  inTransaction(db.orm, () => {
    if (!columnsOf(db, "factories").has("stages_json")) return;
    retireStageRuns(db.orm, new Date().toISOString());
    db.raw.exec(`ALTER TABLE factories DROP COLUMN stages_json`);
  });

/**
 * Idempotent data repairs. Worker completions once recorded paid provider cost as 'cash',
 * a kind the spend summary never counted; it is 'billed' spend.
 */
const DATA_REPAIRS = `
UPDATE spend_entries SET cost_kind = 'billed' WHERE cost_kind = 'cash';
-- Antigravity was stored as "acp" before Factorify spoke the Agent Client Protocol.
UPDATE agent_sessions SET protocol = 'agy-stream-json' WHERE protocol = 'acp';
UPDATE provider_credentials SET protocol = 'agy-stream-json' WHERE protocol = 'acp';
-- A run that passed before its reward was kept with it had earned its arm its score, or everything without one.
UPDATE factory_runs SET arm_reward = MIN(1, MAX(0, COALESCE(rubric_score, 100) / 100.0))
  WHERE status = 'passed' AND published_at IS NOT NULL AND arm_reward IS NULL;
`;

const immutable = (table: string, name = table): string => `
CREATE TRIGGER IF NOT EXISTS trg_${name}_no_update
  BEFORE UPDATE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_${name}_no_delete
  BEFORE DELETE ON ${table}
  BEGIN SELECT RAISE(ABORT, '${table} is immutable'); END;
`;

/** Spend caps and unit costs are worked out from these rows, so a correction is a row of its own. Made after the repair of old rows. */
const SPEND_GUARDS = immutable("spend_entries", "spend") + immutable("step_usage") + immutable("run_closings");

/**
 * Which tables this program knows, kept in the file as user_version. Raise it with every migration: a
 * program that knows a lower number refuses to open the file (INV-DUR-035).
 */
export const SCHEMA_VERSION = 2;

export const runMigrations = (db: SqliteDb): Effect.Effect<void, ControlPlaneError> =>
  Effect.gen(function* () {
    // One commit for them all: each commit waits for the disk, and a new database has some 150 statements.
    yield* inTransaction(db.orm, () => db.raw.exec(DDL + SERVICE_ACCOUNTS_DDL + STEP_USAGE_DDL + RUN_CLOSINGS_DDL + FACTORY_STOPS_DDL + SUPERVISORS_DDL));
    yield* ensureColumns(db, "factory_runs", FACTORY_RUNS_EXTRA_COLUMNS);
    yield* notePrunedRuns(db);
    yield* ensureColumns(db, "queues", QUEUES_EXTRA_COLUMNS);
    yield* ensureColumns(db, "workers", WORKERS_EXTRA_COLUMNS);
    yield* ensureColumns(db, "workflow_journal", WORKFLOW_JOURNAL_EXTRA_COLUMNS);
    yield* ensureColumns(db, "factories", FACTORIES_EXTRA_COLUMNS);
    yield* ensureColumns(db, "bandit_arms", BANDIT_ARMS_EXTRA_COLUMNS);
    yield* ensureColumns(db, "alerts", ALERTS_EXTRA_COLUMNS);
    yield* ensureColumns(db, "annotations", ANNOTATIONS_EXTRA_COLUMNS);
    yield* ensureColumns(db, "approval_gates", APPROVAL_GATES_EXTRA_COLUMNS);
    yield* ensureColumns(db, "annotation_views", ANNOTATION_VIEWS_EXTRA_COLUMNS);
    yield* ensureColumns(db, "webhook_deliveries", WEBHOOK_DELIVERIES_EXTRA_COLUMNS);
    yield* ensureColumns(db, "workflow_signals", WORKFLOW_SIGNALS_EXTRA_COLUMNS);
    yield* ensureColumns(db, "provider_credentials", PROVIDER_CREDENTIALS_EXTRA_COLUMNS);
    yield* inTransaction(db.orm, () => db.raw.exec(DROP_NEEDLESS_INDEXES + POST_MIGRATION_INDEXES + DATA_REPAIRS + SPEND_GUARDS));
    yield* removeStages(db);
    yield* attempt("exec", () => db.raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`));
  });
