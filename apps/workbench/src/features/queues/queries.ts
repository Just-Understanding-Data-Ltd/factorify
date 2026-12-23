import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { DashboardTag, QueueTag, WorkflowsTag } from "@wb/lib/tags";

export class QueuesQuery extends Query.Service<QueuesQuery>()("workbench/Queues", {
  success: cp.queues.listQueues.output.fields.queues,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [QueueTag],
}) {
  static readonly layer = this.toLayer(() => api.ask(cp.queues.listQueues, {}).pipe(Effect.map(({ queues }) => queues)));
}

/** Puts new runs of a factory on a queue. */
export class PushRunCommand extends Command.Service<PushRunCommand>()("workbench/PushRun", {
  args: cp.queues.pushToQueue.input.fields,
  success: cp.queues.pushToQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, WorkflowsTag, QueueTag],
}) {
  static readonly layer = this.toLayer((runs) => api.ask(cp.queues.pushToQueue, runs));
}

export class PushCsvCommand extends Command.Service<PushCsvCommand>()("workbench/PushCsv", {
  args: cp.queues.pushCsvToQueue.input.fields,
  success: cp.queues.pushCsvToQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, WorkflowsTag, QueueTag],
}) {
  static readonly layer = this.toLayer((rows) => api.ask(cp.queues.pushCsvToQueue, rows, { headers: { "Content-Type": "text/csv" } }));
}

export const QueuesQueriesLayer = Layer.mergeAll(QueuesQuery.layer, PushRunCommand.layer, PushCsvCommand.layer);
