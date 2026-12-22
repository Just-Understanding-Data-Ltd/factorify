import { rowBuilder } from "@tx-agent-kit/testing";
import { workerHeartbeats, workers } from "./schema";

export const createWorkersFactory = rowBuilder(workers);
export const createWorkerHeartbeatsFactory = rowBuilder(workerHeartbeats);
