import { Schema, Struct } from "effect";
import { AlertSchema, AuditLogRowSchema } from "@domains/audit/api";
import { EventCountsSchema } from "@domains/factory-runs/api";
import { WorkerHeartbeatSchema } from "@domains/hosts/api";
import { SpendSummarySchema } from "@domains/spend/api";
import { ConfigWarningSchema, FactorifyConfigSchema } from "@factorify/config/schema";
import { contract, PageEndFields, QueryCursor, QueryPageSize, WRITE_IDEMPOTENT } from "../../platform/contract";

export const getConfig = contract({
  id: "config.get",
  summary: "Read the live configuration, without storage paths or other host-only settings, and what in config.toml does nothing.",
  details: "`warnings` lists each line of config.toml that does not count as it is written, and what counts instead.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/config" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    config: FactorifyConfigSchema.mapFields(Struct.omit(["controlPlane", "machines"])),
    warnings: Schema.Array(ConfigWarningSchema),
  }),
});

export const getRuntimeMetrics = contract({
  id: "metrics.runtime",
  summary: "Read the control plane's own request, event-loop and database metrics.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/metrics/runtime" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    runtime: Schema.Struct({
      uptimeSec: Schema.Finite,
      totalRequests: Schema.Finite,
      error4xxCount: Schema.Finite,
      error5xxCount: Schema.Finite,
      p50LatencyMs: Schema.Finite,
      p95LatencyMs: Schema.Finite,
      p99LatencyMs: Schema.Finite,
      rssMb: Schema.Finite,
      heapUsedMb: Schema.Finite,
      sqliteDbBytes: Schema.Finite,
      sqliteWalBytes: Schema.Finite,
      sseSubscribers: Schema.Finite,
    }),
  }),
});

export const getAnalytics = contract({
  id: "analytics.get",
  summary: "Read the dashboard analytics with a count of every instrumentation event type.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/analytics" },
  input: Schema.Struct({}),
  output: Schema.Struct({
    statusCounts: Schema.Array(Schema.Struct({ status: Schema.String, cnt: Schema.Finite })),
    stageCounts: Schema.Array(Schema.Struct({ current_stage: Schema.String, cnt: Schema.Finite })),
    /** By the names that the run list takes as `bucket`, and `all`. */
    bucketCounts: Schema.Record(Schema.String, Schema.Finite),
    scoreBuckets: Schema.Array(Schema.Struct({ bucket: Schema.String, cnt: Schema.Finite })),
    /** The last 24 hours in which a run was created, the oldest first. */
    hourlyThroughput: Schema.Array(Schema.Struct({ hour: Schema.String, passed: Schema.Finite, failed: Schema.Finite, total: Schema.Finite })),
    workerHistory: Schema.Array(WorkerHeartbeatSchema),
    eventCounts: EventCountsSchema,
  }),
});

export const listAudit = contract({
  id: "audit.list",
  summary: "Page through the audit log, newest first, by keyset cursor.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/audit" },
  input: Schema.Struct({ cursor: QueryCursor, limit: QueryPageSize(30) }),
  output: Schema.Struct({ items: Schema.Array(AuditLogRowSchema), ...PageEndFields }),
});

export const getSpend = contract({
  id: "spend.get",
  summary: "Read what was billed today (UTC) and in all, the total of each provider, and the configured spend caps.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/spend" },
  input: Schema.Struct({}),
  output: Schema.Struct({ summary: SpendSummarySchema, caps: FactorifyConfigSchema.fields.spend }),
});

export const listAlerts = contract({
  id: "alerts.list",
  summary: "List the alerts raised by queues, runs and spend caps, the open ones first.",
  details: "At most 100, the newest first among the open ones and among the acknowledged ones.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/alerts" },
  input: Schema.Struct({}),
  output: Schema.Struct({ alerts: Schema.Array(AlertSchema) }),
});

export const acknowledgeAlert = contract({
  id: "alerts.acknowledge",
  summary: "Acknowledge an alert so it stops showing as open.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/alerts/:alertId/ack" },
  input: Schema.Struct({ alertId: Schema.String }),
  output: Schema.Struct({ ok: Schema.Literal(true), id: Schema.String }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [getConfig, getRuntimeMetrics, getAnalytics, listAudit, getSpend, listAlerts, acknowledgeAlert] as const;
