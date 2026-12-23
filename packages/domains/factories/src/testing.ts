import { rowBuilder } from "@factorify/testing";
import { benchmarkCases, benchmarkRuns, benchmarkSuites, factories, factoryStops, supervisors, webhookDeliveries, webhookTriggers, workflowSchedules, workflowViews } from "./schema";

export const createFactoriesFactory = rowBuilder(factories);
export const createWorkflowSchedulesFactory = rowBuilder(workflowSchedules);
export const createBenchmarkSuitesFactory = rowBuilder(benchmarkSuites);
export const createBenchmarkCasesFactory = rowBuilder(benchmarkCases);
export const createBenchmarkRunsFactory = rowBuilder(benchmarkRuns);
export const createWebhookTriggersFactory = rowBuilder(webhookTriggers);
export const createWebhookDeliveriesFactory = rowBuilder(webhookDeliveries);
export const createWorkflowViewsFactory = rowBuilder(workflowViews);
export const createFactoryStopsFactory = rowBuilder(factoryStops);
export const createSupervisorsFactory = rowBuilder(supervisors);

/** Signs a webhook body the way an outside sender does, for tests that post to an ingest path. */
export { signWebhookPayload } from "./webhook-trigger";
