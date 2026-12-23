import { Schema } from "effect";
import { contract, QueryCursor, QueryWholeNumber, WRITE_IDEMPOTENT } from "./contract";

export const getConfig = contract({
  id: "config.get",
  summary: "Read the live configuration, without storage paths or other host-only settings, and what in config.toml does nothing.",
  details: "`warnings` lists each line of config.toml that does not count as it is written, and what counts instead.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/config" },
  input: Schema.Struct({}),
});

export const getRuntimeMetrics = contract({
  id: "metrics.runtime",
  summary: "Read the control plane's own request, event-loop and database metrics.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/metrics/runtime" },
  input: Schema.Struct({}),
});

export const getAnalytics = contract({
  id: "analytics.get",
  summary: "Read the dashboard analytics with a count of every instrumentation event type.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/analytics" },
  input: Schema.Struct({}),
});

export const listAudit = contract({
  id: "audit.list",
  summary: "Page through the audit log, newest first, by keyset cursor.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/audit" },
  input: Schema.Struct({ cursor: QueryCursor, limit: QueryWholeNumber(30, "How many, up to 200.") }),
});

export const getSpend = contract({
  id: "spend.get",
  summary: "Read what was billed today (UTC) and in all, the total of each provider, and the configured spend caps.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/spend" },
  input: Schema.Struct({}),
});

export const listAlerts = contract({
  id: "alerts.list",
  summary: "List the alerts raised by queues, runs and spend caps.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/alerts" },
  input: Schema.Struct({}),
});

export const acknowledgeAlert = contract({
  id: "alerts.acknowledge",
  summary: "Acknowledge an alert so it stops showing as open.",
  auth: "tailscale-operator",
  http: { method: "POST", path: "/v1/alerts/:alertId/ack" },
  input: Schema.Struct({ alertId: Schema.String }),
  effects: WRITE_IDEMPOTENT,
});

export const contracts = [getConfig, getRuntimeMetrics, getAnalytics, listAudit, getSpend, listAlerts, acknowledgeAlert] as const;
