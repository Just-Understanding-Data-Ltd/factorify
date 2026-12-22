import { rowBuilder } from "@tx-agent-kit/testing";
import { benchmarkCases, benchmarkRuns, benchmarkSuites, workflowSchedules } from "./schema";

export const createWorkflowSchedulesFactory = rowBuilder(workflowSchedules);
export const createBenchmarkSuitesFactory = rowBuilder(benchmarkSuites);
export const createBenchmarkCasesFactory = rowBuilder(benchmarkCases);
export const createBenchmarkRunsFactory = rowBuilder(benchmarkRuns);

/** Signs a webhook body the way an outside sender does, for tests that post to an ingest path. */
export { signWebhookPayload } from "./webhook-trigger";
