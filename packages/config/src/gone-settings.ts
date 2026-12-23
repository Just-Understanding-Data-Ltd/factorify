/** What does the work now of the settings that config.toml once had. Files from before still hold them. */

const AN_ENRICHER = "Transcripts, embeddings and the like are the work of a step of a workflow.";
const NOTHING = "Nothing replaced it.";

export const GONE_SETTINGS: ReadonlyMap<string, string> = new Map([
  ["control_plane.host", "Set FACTORIFY_BIND_HOST in the environment instead."],
  ["control_plane.port", "Set FACTORIFY_PORT in the environment instead."],
  ["control_plane.sqlite_path", "Set FACTORIFY_SQLITE_PATH in the environment instead."],
  ["control_plane.auth_mode", "Set FACTORIFY_OPERATOR_TOKEN and FACTORIFY_WORKER_TOKEN in the environment to ask for a token."],
  ["storage.r2_account_id", "Set R2_ACCOUNT_ID in the environment instead."],
  ["storage.r2_bucket", "Set R2_BUCKET in the environment instead."],
  ["storage.r2_secret_ref_prefix", "Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY in the environment instead."],
  ["storage.evict_intermediate_after_run", "A worker always removes a run's working folder after a week in which nothing touched it."],
  [
    "storage.r2_backup_required",
    "The database is copied to R2 as often as [backups] every_hours says, but only when R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY are set in the environment of the control plane.",
  ],
  ["storage.local_final_min_free_gb", "local_files_min_free_gb does this, once move_local_files_to_r2 = true."],
  ["storage.local_final_max_age_days", "local_files_max_age_days does this, once move_local_files_to_r2 = true."],
  ["enrichment.enabled", AN_ENRICHER],
  ["enrichment.auto_probe_media", "The size and length of published pictures, videos and sounds are always measured."],
  ["enrichment.worker_capabilities", "FACTORIFY_QUEUES in the environment of a worker says what it can do."],
  ["enrichment.default_enricher_ids", AN_ENRICHER],
  ["spend.oauth_reserve_floor_pct", NOTHING],
  ["provider_pacing.enabled", NOTHING],
  ["provider_pacing.reserve_floor_pct", NOTHING],
  ["provider_pacing.max_boost_multiplier", NOTHING],
  ["provider_pacing.min_throttle_multiplier", NOTHING],
  ["workers.primary_agent_bridge_host", "Every worker with an agent queue in FACTORIFY_QUEUES can ask agents."],
  ["optimizer.auto_trigger_enabled", "[gepa] enabled does this."],
  ["optimizer.auto_trigger_every_runs", "[gepa] every_runs does this."],
  ["optimizer.max_cash_usd_per_cycle", "[gepa] max_per_day limits how many proposals are made, and [spend] what a run may cost."],
  ["ui.mobile_entry_route", NOTHING],
  ["ui.desktop_entry_route", NOTHING],
  ["ui.default_unannotated_only", NOTHING],
]);
