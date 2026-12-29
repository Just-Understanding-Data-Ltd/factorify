import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { asking, untilGone } from "@wb/lib/queries";
import { AuditTag, WorkspacesTag } from "@wb/lib/tags";

const { changeWorkspaceBudget, getWorkspaceUsage, listWorkspaceBudgets, removeWorkspaceBudget } = cp.workspaceBudgets;

/** Every budget there is, also of a workspace that has no run yet. */
export class WorkspaceBudgetsQuery extends Query.Service<WorkspaceBudgetsQuery>()("workbench/WorkspaceBudgets", {
  success: listWorkspaceBudgets.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [WorkspacesTag],
}) {
  static readonly layer = this.toLayer(() => api.ask(listWorkspaceBudgets, {}));
}

/**
 * What one workspace has spent this month, and how many of its runs go on. Any name is asked for: one that the control
 * plane does not take is an answer that says so, in the row of that workspace, and not a page that does not come up.
 */
export class WorkspaceUsageQuery extends Query.Service<WorkspaceUsageQuery>()("workbench/WorkspaceUsage", {
  args: { workspaceId: Schema.String },
  success: getWorkspaceUsage.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  // What a run costs grows while it goes on, and not every cent of it is told as it is spent.
  refetchInterval: (result) => (result._tag === "Success" && result.value.activeRuns > 0 ? "15 seconds" : undefined),
  tags: [WorkspacesTag],
}) {
  static readonly layer = this.toLayer((workspace) => api.ask(getWorkspaceUsage, workspace));
}

/** Changes the limits that are named, and keeps the others: also those that somebody else set meanwhile. */
export class ChangeWorkspaceBudgetCommand extends Command.Service<ChangeWorkspaceBudgetCommand>()("workbench/ChangeWorkspaceBudget", asking(changeWorkspaceBudget, [WorkspacesTag, AuditTag])) {
  static readonly layer = this.toLayer((change) => api.ask(changeWorkspaceBudget, change));
}

export class RemoveWorkspaceBudgetCommand extends Command.Service<RemoveWorkspaceBudgetCommand>()("workbench/RemoveWorkspaceBudget", asking(removeWorkspaceBudget, [WorkspacesTag, AuditTag])) {
  static readonly layer = this.toLayer((workspace) => untilGone(api.ask(removeWorkspaceBudget, workspace), { ok: true }));
}

export const WorkspacesQueriesLayer = Layer.mergeAll(WorkspaceBudgetsQuery.layer, WorkspaceUsageQuery.layer, ChangeWorkspaceBudgetCommand.layer, RemoveWorkspaceBudgetCommand.layer);
