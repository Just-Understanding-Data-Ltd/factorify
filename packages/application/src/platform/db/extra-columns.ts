/** The columns that tables gained after they were first made, which `runMigrations` adds to a database that lacks them. */

/** By table: each column with its type and what else is said of it. */
export const EXTRA_COLUMNS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  factory_runs: [
    ["parent_run_id", "TEXT"],
    ["parent_stage_id", "TEXT"],
    ["root_run_id", "TEXT"],
    ["depth", "INTEGER NOT NULL DEFAULT 0"],
    ["not_before", "TEXT"],
    // What a child run does when its parent closes first. Null: spawned before policies, request_cancel.
    ["parent_close_policy", "TEXT"],
    // The run's opt-in execution timeout, counted from creation or its latest reset. Null: none.
    ["execution_timeout_sec", "INTEGER"],
    ["required_capabilities", "TEXT"],
    ["arm_reward", "REAL"],
    ["answered_by_json", "TEXT"],
    ["counted_arm_id", "TEXT"],
    // The workspace that the run belongs to. Null: none.
    ["workspace_id", "TEXT"],
  ],
  // The workspace of the run that paid. Null: none. Rows from before it are given theirs once (SPEND_WORKSPACE_REPAIR).
  spend_entries: [["workspace_id", "TEXT"]],
  queues: [
    ["spend_cap_millicents", "INTEGER"],
    // What an adaptive queue's limit (cwnd) goes by: see packages/domains/queues.
    ["healthy_streak", "INTEGER NOT NULL DEFAULT 0"],
    ["shrunk_at", "TEXT"],
    ["last_signal", "TEXT"],
  ],
  factories: [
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
  ],
  alerts: [
    ["factory_id", "TEXT"],
    ["run_id", "TEXT"],
    // An alert from before some only told a person something waits for them.
    ["needs_you", "INTEGER NOT NULL DEFAULT 1"],
  ],
  // Where a proposed arm came from, as ArmProposalSchema JSON; null for every other arm.
  bandit_arms: [["proposal_json", "TEXT"]],
  workers: [
    ["workflows_json", "TEXT NOT NULL DEFAULT '[]'"],
    // Null until the worker reports one.
    ["load_json", "TEXT"],
    // Null for a worker that does not say which process it is.
    ["instance_id", "TEXT"],
    ["drained", "INTEGER NOT NULL DEFAULT 0"],
  ],
  // What a row says when it is one named entry of a typed workflow; all null on every other row.
  workflow_journal: [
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
  ],
  annotations: [
    // The review it was given at.
    ["review", "TEXT"],
    // What that review's page asked for besides the verdict.
    ["data_json", "TEXT NOT NULL DEFAULT '{}'"],
    // The comparison with another run it was given in.
    ["comparison_id", "TEXT"],
    // The pictures and films a reviewer attached to it.
    ["attachments_json", "TEXT NOT NULL DEFAULT '[]'"],
  ],
  // What the reviewer said with the decision.
  approval_gates: [["annotation_id", "TEXT"]],
  // The review settings the vertical last supplied (what a reload follows and Reset restores).
  annotation_views: [["plugin_config_json", "TEXT"]],
  run_comparisons: [
    ["a_attempts", "INTEGER"],
    ["b_attempts", "INTEGER"],
  ],
  provider_credentials: [
    ["models_json", "TEXT"],
    ["models_reported_at", "TEXT"],
    ["models_worker_id", "TEXT"],
    ["limits_json", "TEXT"],
    ["limits_reported_at", "TEXT"],
  ],
  webhook_deliveries: [["signed_sha256", "TEXT"]],
  // The workspace that the runs they start belong to. Null: none.
  workflow_schedules: [["workspace_id", "TEXT"]],
  webhook_triggers: [["workspace_id", "TEXT"]],
  // A sender's id for one send, so a retried send is answered with the first signal.
  workflow_signals: [["request_id", "TEXT"]],
};
