import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking } from "@wb/lib/queries";
import { CleanupsTag, DashboardTag, WorkflowsTag } from "@wb/lib/tags";

/** What the disks have free comes with the reports of the workers, so it is read again whenever they are. */
export class CleanupsQuery extends Query.Service<CleanupsQuery>()("workbench/Cleanups", {
  args: cp.cleanups.getCleanups.input.fields,
  success: cp.cleanups.getCleanups.output,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [CleanupsTag, DashboardTag],
}) {
  static readonly layer = this.toLayer((question) => api.ask(cp.cleanups.getCleanups, question));
}

export class SetCleanupSettingsCommand extends Command.Service<SetCleanupSettingsCommand>()("workbench/SetCleanupSettings", asking(cp.cleanups.setCleanupSettings, [CleanupsTag])) {
  static readonly layer = this.toLayer((settings) => api.ask(cp.cleanups.setCleanupSettings, settings));
}

export class StartCleanupCommand extends Command.Service<StartCleanupCommand>()("workbench/StartCleanup", asking(cp.cleanups.startCleanup, [CleanupsTag, WorkflowsTag])) {
  static readonly layer = this.toLayer((cleanup) => api.ask(cp.cleanups.startCleanup, cleanup));
}

export const CleanupsQueriesLayer = Layer.mergeAll(CleanupsQuery.layer, SetCleanupSettingsCommand.layer, StartCleanupCommand.layer);
