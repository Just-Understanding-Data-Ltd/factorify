import { rowBuilder } from "@factorify/testing";
import { workerHeartbeats, workers } from "./schema";

export const createWorkersFactory = rowBuilder(workers);
export const createWorkerHeartbeatsFactory = rowBuilder(workerHeartbeats);
