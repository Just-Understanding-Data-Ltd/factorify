import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Command } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { DashboardTag, QueueTag, WorkflowsTag } from "@wb/lib/tags";

export class PushCsvCommand extends Command.Service<PushCsvCommand>()("workbench/PushCsv", {
  args: cp.queues.pushCsvToQueue.input.fields,
  success: cp.queues.pushCsvToQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, WorkflowsTag, QueueTag],
}) {
  static readonly layer = this.toLayer((rows) => api.ask(cp.queues.pushCsvToQueue, rows, { headers: { "Content-Type": "text/csv" } }));
}

export const QueuesQueriesLayer = PushCsvCommand.layer;
