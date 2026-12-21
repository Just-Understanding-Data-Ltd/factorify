// Test-only row builders backed by @tx-agent-kit/testing.
import { makeTableFactory } from "@tx-agent-kit/testing";
import { hosts } from "./schema";
import { workerHeartbeats, workers } from "./schema.control-plane";

export const hostsFactory = makeTableFactory(hosts, {
  required: ["tenantId"],
});

export const createHostsFactory = hostsFactory.buildInsert;

export const workersFactory = makeTableFactory(workers);

export const createWorkersFactory = workersFactory.buildInsert;

export const workerHeartbeatsFactory = makeTableFactory(workerHeartbeats);

export const createWorkerHeartbeatsFactory = workerHeartbeatsFactory.buildInsert;

export const testFactories = {
  "hosts": createHostsFactory,
  "workers": createWorkersFactory,
  "worker_heartbeats": createWorkerHeartbeatsFactory,
};
