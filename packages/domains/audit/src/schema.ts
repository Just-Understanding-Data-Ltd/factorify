import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Tables of the control plane's SQLite database. Property keys equal the column names, so a selected row is the
 * snake_case record the control-plane HTTP API already serves. The columns, defaults and indexes
 * match the hand-written DDL in packages/application/src/platform/db/migrations.ts, which
 * drizzle-parity.test.ts checks until Drizzle migrations own this database.
 */

/**
 * Something that a person is told of: a queue that keeps failing, or what a supervisor did. Deduplicated by key within
 * a cooldown.
 */
export const alerts = sqliteTable(
  "alerts",
  {
    id: text("id").primaryKey(),
    dedupe_key: text("dedupe_key").notNull(),
    kind: text("kind").notNull(),
    severity: text("severity").notNull(),
    title: text("title").notNull(),
    detail: text("detail").notNull(),
    from_address: text("from_address").notNull(),
    /** 0 or 1; served as a number. */
    acknowledged: integer("acknowledged").notNull().default(0),
    created_at: text("created_at").notNull(),
    /** The factory and the run that it is about, where it is about one. */
    factory_id: text("factory_id"),
    run_id: text("run_id"),
    /** 1 when it waits for a person to do something, and 0 when they are only told. */
    needs_you: integer("needs_you").notNull().default(1),
  },
  // The DDL orders created_at DESC; the phase B baseline migration must keep that order.
  (t) => [index("idx_alerts_dedupe").on(t.dedupe_key, t.created_at)],
);

/** What operators did. Triggers in the DDL reject UPDATE and DELETE. */
export const auditLog = sqliteTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    resource_type: text("resource_type").notNull(),
    resource_id: text("resource_id").notNull(),
    detail_json: text("detail_json").notNull().default("{}"),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_audit_keyset").on(t.created_at, t.id)],
);

/**
 * Who is told of what runs do, by a signed call to an address of theirs. Nothing to do with the webhook triggers of the
 * factories domain, which take calls in and start runs.
 */
export const outboundWebhooks = sqliteTable("outbound_webhooks", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  /** Only the runs of this workspace are told of. Null tells of every run, of a workspace or of none. */
  workspace_id: text("workspace_id"),
  /** JSON list of the events that are told of, such as "run.completed". */
  events_json: text("events_json").notNull(),
  encrypted_secret: text("encrypted_secret").notNull(),
  secret_hint: text("secret_hint").notNull(),
  /** Where people reach the workbench, for the links that are sent. Null sends paths. */
  workbench_url: text("workbench_url"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** Where the event log ended when it was made or last turned on: it is told of nothing up to there. */
  start_seq: integer("start_seq").notNull().default(0),
  /** How many tries in a row did not get through, over all of its deliveries. 0 once one does, or it is turned on again. */
  failure_count: integer("failure_count").notNull().default(0),
  /** How the last try ended: "delivered", or "failed". Null before the first since it was made or turned on. */
  last_status: text("last_status"),
  /** Why the last try that failed did, until one gets through. */
  last_error: text("last_error"),
  last_attempt_at: text("last_attempt_at"),
  last_success_at: text("last_success_at"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
});

/**
 * One thing that one webhook is told of, and how telling it went. A row is made in the order of the events, and those of a
 * webhook are sent in that order, one at a time.
 */
export const outboundWebhookDeliveries = sqliteTable(
  "outbound_webhook_deliveries",
  {
    id: text("id").primaryKey(),
    webhook_id: text("webhook_id").notNull(),
    /** The event of the log that it tells of, which a webhook is told of once. A ping names itself. */
    event_id: text("event_id").notNull(),
    /** Where that event is in the log, which is the order of sending. */
    event_seq: integer("event_seq").notNull(),
    event_type: text("event_type").notNull(),
    run_id: text("run_id"),
    /** What is sent, as JSON text: the signature covers exactly this. */
    body_json: text("body_json").notNull(),
    /** "pending" until it got through ("delivered") or was given up ("failed"). */
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** When it is tried next. Null once it is no longer pending. */
    next_attempt_at: text("next_attempt_at"),
    /** The status that the receiver answered the last try with, when it answered. */
    response_status: integer("response_status"),
    last_error: text("last_error"),
    created_at: text("created_at").notNull(),
    /** When it got through, or was given up. */
    finished_at: text("finished_at"),
  },
  (t) => [
    uniqueIndex("idx_outbound_deliveries_event").on(t.webhook_id, t.event_id),
    index("idx_outbound_deliveries_lane").on(t.webhook_id, t.status, t.event_seq),
    index("idx_outbound_deliveries_created").on(t.created_at),
  ],
);

/** How far the event log has been read for the webhooks: the place of the last event that was looked at. One row. */
export const outboundWebhookCursor = sqliteTable("outbound_webhook_cursor", {
  name: text("name").primaryKey(),
  event_seq: integer("event_seq").notNull(),
});

export const controlPlaneTables = { auditLog, alerts, outboundWebhooks, outboundWebhookDeliveries, outboundWebhookCursor };
