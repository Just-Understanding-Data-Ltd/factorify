import { controlPlaneTables as factories } from "@tx-agent-kit/factories/schema.control-plane";
import { controlPlaneTables as agents } from "@tx-agent-kit/agents/schema.control-plane";
import { controlPlaneTables as factoryRuns } from "@tx-agent-kit/factory-runs/schema.control-plane";
import { controlPlaneTables as annotations } from "@tx-agent-kit/annotations/schema.control-plane";
import { controlPlaneTables as hosts } from "@tx-agent-kit/hosts/schema.control-plane";
import { controlPlaneTables as auth } from "@tx-agent-kit/auth/schema.control-plane";
import { controlPlaneTables as audit } from "@tx-agent-kit/audit/schema.control-plane";

/**
 * Tables of the control plane's SQLite database on the server (node:sqlite), owned by the
 * domains like every edge table. They are not part of the edge D1/Postgres migrations.
 */
export const controlPlaneSchema = {
  ...factories,
  ...factoryRuns,
  ...agents,
  ...annotations,
  ...hosts,
  ...audit,
  ...auth,
};

export const controlPlaneOwnership = {
  factories,
  "factory-runs": factoryRuns,
  agents,
  annotations,
  hosts,
  audit,
  auth,
};

/**
 * Control-plane tables still waiting for their non-destructive tenant_id column
 * (docs/design/control-plane-on-drizzle.md, step 5). Every other control-plane table must carry
 * a NOT NULL tenant_id. The list only shrinks: lint:project fails on an entry whose table already
 * has the column or is not registered.
 */
export const controlPlaneTablesAwaitingTenantId: ReadonlyArray<string> = [
  "workflow_schedules",
  "factory_events",
  "run_enrichments",
  "webhook_triggers",
  "webhook_deliveries",
  "benchmark_suites",
  "benchmark_cases",
  "benchmark_runs",
  "provider_credentials",
  "provider_oauth_flows",
  "run_activities",
  "agent_messages",
  "agent_stream_items",
  "provider_quotas",
  "workflow_journal",
  "approval_gates",
  "workflow_signals",
  "agent_sessions",
  "agent_threads",
  "run_metrics",
  "workflow_views",
  "annotation_views",
  "workers",
  "worker_heartbeats",
  "alerts",
  "artifacts",
  "run_spans",
];
