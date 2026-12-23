/** The rows of a factory, a queue and a worker, as the control plane's lists answer them. */
import type { AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import type { FactoryPayloadField } from "@factorify/application/control-plane/schemas";

export type { FactoryPayloadField };

export type QueueRow = AnswerOf<typeof cp.queues.listQueues>["queues"][number];

export type WorkerRow = AnswerOf<typeof cp.workers.listWorkers>["workers"][number];

export type FactoryRow = AnswerOf<typeof cp.factories.listFactories>["factories"][number];
