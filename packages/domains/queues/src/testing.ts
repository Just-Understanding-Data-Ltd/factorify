// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { queues } from "./schema";

export const queuesFactory = makeTableFactory(queues, {
  required: ["tenantId"],
});

export const createQueuesFactory = queuesFactory.buildInsert;

export const testFactories = {
  "queues": createQueuesFactory,
};
