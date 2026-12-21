// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { bandit_arms } from "./schema";

export const bandit_armsFactory = makeTableFactory(bandit_arms, {
  required: ["tenantId"],
});

export const createBanditArmsFactory = bandit_armsFactory.buildInsert;

export const testFactories = {
  "bandit_arms": createBanditArmsFactory,
};
