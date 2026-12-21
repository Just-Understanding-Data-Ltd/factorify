// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { spend } from "./schema";

export const spendFactory = makeTableFactory(spend, {
  required: ["tenantId"],
});

export const createSpendFactory = spendFactory.buildInsert;

export const testFactories = {
  "spend": createSpendFactory,
};
