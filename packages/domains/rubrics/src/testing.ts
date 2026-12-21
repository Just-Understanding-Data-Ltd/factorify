// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { rubrics } from "./schema";

export const rubricsFactory = makeTableFactory(rubrics, {
  required: ["tenantId"],
});

export const createRubricsFactory = rubricsFactory.buildInsert;

export const testFactories = {
  "rubrics": createRubricsFactory,
};
