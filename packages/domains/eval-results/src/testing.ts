// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { eval_results } from "./schema";

export const eval_resultsFactory = makeTableFactory(eval_results, {
  required: ["tenantId"],
});

export const createEvalResultsFactory = eval_resultsFactory.buildInsert;

export const testFactories = {
  "eval_results": createEvalResultsFactory,
};
