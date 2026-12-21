// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { factories } from "./schema";
import {
  benchmarkCases,
  benchmarkRuns,
  benchmarkSuites,
  webhookDeliveries,
  webhookTriggers,
  workflowSchedules,
  workflowViews,
} from "./schema.control-plane";

export const factoriesFactory = makeTableFactory(factories, {
  required: ["tenantId"],
});

export const createFactoriesFactory = factoriesFactory.buildInsert;

export const workflowSchedulesFactory = makeTableFactory(workflowSchedules);

export const createWorkflowSchedulesFactory = workflowSchedulesFactory.buildInsert;

export const webhookTriggersFactory = makeTableFactory(webhookTriggers);

export const createWebhookTriggersFactory = webhookTriggersFactory.buildInsert;

export const webhookDeliveriesFactory = makeTableFactory(webhookDeliveries);

export const createWebhookDeliveriesFactory = webhookDeliveriesFactory.buildInsert;

export const benchmarkSuitesFactory = makeTableFactory(benchmarkSuites);

export const createBenchmarkSuitesFactory = benchmarkSuitesFactory.buildInsert;

export const benchmarkCasesFactory = makeTableFactory(benchmarkCases);

export const createBenchmarkCasesFactory = benchmarkCasesFactory.buildInsert;

export const benchmarkRunsFactory = makeTableFactory(benchmarkRuns);

export const createBenchmarkRunsFactory = benchmarkRunsFactory.buildInsert;

export const workflowViewsFactory = makeTableFactory(workflowViews);

export const createWorkflowViewsFactory = workflowViewsFactory.buildInsert;

export const testFactories = {
  "factories": createFactoriesFactory,
  "workflow_schedules": createWorkflowSchedulesFactory,
  "webhook_triggers": createWebhookTriggersFactory,
  "webhook_deliveries": createWebhookDeliveriesFactory,
  "benchmark_suites": createBenchmarkSuitesFactory,
  "benchmark_cases": createBenchmarkCasesFactory,
  "benchmark_runs": createBenchmarkRunsFactory,
  "workflow_views": createWorkflowViewsFactory,
};

/** Signs a webhook body the way an outside sender does, for tests that post to an ingest path. */
export { signWebhookPayload } from "./webhook-trigger";
