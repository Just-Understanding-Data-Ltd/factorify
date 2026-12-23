import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/control-plane/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database.
 */
export const providerCredentials = sqliteTable("provider_credentials", {
  provider_id: text("provider_id").primaryKey(),
  display_name: text("display_name").notNull(),
  protocol: text("protocol").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  auth_mode: text("auth_mode", { enum: ["oauth", "api_key"] })
    .notNull()
    .default("oauth"),
  /** AES-256-GCM ciphertext from the caller's cipher; never served. */
  encrypted_api_key: text("encrypted_api_key"),
  key_hint: text("key_hint"),
  binary_path: text("binary_path"),
  home_path: text("home_path"),
  base_url: text("base_url"),
  default_model: text("default_model"),
  is_builtin: integer("is_builtin", { mode: "boolean" }).notNull().default(false),
  oauth_status: text("oauth_status", { enum: ["unknown", "authenticated", "unauthenticated", "pending"] })
    .notNull()
    .default("unknown"),
  oauth_account: text("oauth_account"),
  updated_at: text("updated_at").notNull(),
  /** The models a worker that has the agent last found, with their settings (ReportedModels). */
  models_json: text("models_json"),
  models_reported_at: text("models_reported_at"),
  models_worker_id: text("models_worker_id"),
});

export const providerOAuthFlows = sqliteTable(
  "provider_oauth_flows",
  {
    flow_id: text("flow_id").primaryKey(),
    provider_id: text("provider_id").notNull(),
    status: text("status", {
      enum: ["pending", "awaiting_url", "awaiting_code", "authenticated", "failed", "cancelled"],
    })
      .notNull()
      .default("pending"),
    auth_method: text("auth_method").notNull().default("oauth"),
    sign_in_url: text("sign_in_url"),
    user_code: text("user_code"),
    /** The one-time code an operator submitted, held until the worker collects it. */
    submitted_code: text("submitted_code"),
    worker_id: text("worker_id"),
    detail_message: text("detail_message"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  // The DDL orders created_at DESC; the Phase B baseline migration must keep that order.
  (t) => [index("idx_provider_oauth_flows_provider").on(t.provider_id, t.created_at)],
);

/** One turn of an agent session's transcript, numbered per session from 0. */
export const agentMessages = sqliteTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    session_id: text("session_id").notNull(),
    run_id: text("run_id").notNull(),
    stage_id: text("stage_id").notNull(),
    turn_index: integer("turn_index").notNull(),
    role: text("role").notNull(),
    mode: text("mode").notNull().default("normal"),
    content_text: text("content_text").notNull().default(""),
    /** JSON array of the artifacts attached to the turn, resolved when it was recorded. */
    attachments_json: text("attachments_json").notNull().default("[]"),
    metadata_json: text("metadata_json").notNull().default("{}"),
    created_at: text("created_at").notNull(),
  },
  (t) => [
    index("idx_agent_messages_run").on(t.run_id, t.stage_id, t.turn_index, t.created_at),
    index("idx_agent_messages_session").on(t.session_id, t.turn_index, t.created_at),
  ],
);

/** A live item an agent streamed during a session: reasoning, a tool call, a text delta, usage. */
export const agentStreamItems = sqliteTable(
  "agent_stream_items",
  {
    id: text("id").primaryKey(),
    run_id: text("run_id").notNull(),
    session_id: text("session_id").notNull(),
    stage_id: text("stage_id").notNull(),
    protocol: text("protocol").notNull().default("claude-agent-rpc"),
    turn_index: integer("turn_index").notNull().default(0),
    item_type: text("item_type").notNull(),
    status: text("status").notNull().default("completed"),
    title: text("title").notNull().default(""),
    detail_text: text("detail_text").notNull().default(""),
    payload_json: text("payload_json").notNull().default("{}"),
    duration_ms: integer("duration_ms"),
    used_tokens: integer("used_tokens"),
    max_tokens: integer("max_tokens"),
    cached_tokens: integer("cached_tokens"),
    reasoning_tokens: integer("reasoning_tokens"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_stream_items_run").on(t.run_id, t.created_at),
    index("idx_stream_items_session").on(t.session_id, t.created_at),
  ],
);

/** How much of a subscription provider's weekly allowance is left, as last reported. */
export const providerQuotas = sqliteTable("provider_quotas", {
  provider_id: text("provider_id").primaryKey(),
  weekly_remaining_pct: real("weekly_remaining_pct").notNull(),
  window_remaining_pct: real("window_remaining_pct"),
  weekly_reset_at: text("weekly_reset_at").notNull(),
  reserve_floor_pct: real("reserve_floor_pct").notNull().default(5),
  updated_at: text("updated_at").notNull(),
});

/** A native agent session (Claude, Codex, pi, ACP, OpenAI-compatible) a worker opened for a run's stage. */
export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    session_id: text("session_id").primaryKey(),
    run_id: text("run_id"),
    stage_id: text("stage_id"),
    protocol: text("protocol").notNull(),
    provider_id: text("provider_id").notNull(),
    /** The harness's own id for the session; empty until the worker reports it. */
    native_session_id: text("native_session_id").notNull(),
    workspace_path: text("workspace_path"),
    /** The session this one was forked from, and the last turn it kept. */
    parent_session_id: text("parent_session_id"),
    forked_from_turn: integer("forked_from_turn"),
    status: text("status").notNull().default("active"),
    created_at: text("created_at").notNull(),
    updated_at: text("updated_at").notNull(),
  },
  (t) => [
    index("idx_sessions_run").on(t.run_id),
    index("idx_sessions_native").on(t.protocol, t.native_session_id),
  ],
);

/** The events of an agent session, in turn order. */
export const agentThreads = sqliteTable(
  "agent_threads",
  {
    id: text("id").primaryKey(),
    session_id: text("session_id").notNull(),
    run_id: text("run_id"),
    stage_id: text("stage_id"),
    turn_index: integer("turn_index").notNull(),
    event_tag: text("event_tag").notNull(),
    payload_json: text("payload_json").notNull(),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_threads_session").on(t.session_id, t.turn_index)],
);

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  protocol: text("protocol").notNull(),
  account_email: text("account_email").notNull(),
  host_slug: text("host_slug").notNull(),
  default_model: text("default_model").notNull(),
  five_hour_remaining_pct: real("five_hour_remaining_pct"),
  weekly_remaining_pct: real("weekly_remaining_pct"),
  resets_at: text("resets_at"),
  updated_at: text("updated_at").notNull(),
});

export const controlPlaneTables = {
  agents,
  providerCredentials,
  providerOAuthFlows,
  agentMessages,
  agentStreamItems,
  providerQuotas,
  agentSessions,
  agentThreads,
};
