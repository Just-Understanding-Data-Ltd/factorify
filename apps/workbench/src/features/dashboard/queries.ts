import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { AuditTag, DashboardTag, QueueTag, WorkflowsTag } from "@wb/lib/tags";
import { DashboardSnapshotDataSchema, FactoryShapeSchema } from "@wb/lib/types";

export class DashboardQuery extends Query.Service<DashboardQuery>()("workbench/Dashboard", {
  success: DashboardSnapshotDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [DashboardTag],
}) {
  static readonly layer = this.toLayer(api.loadDashboard);
}

/** The latest run of a factory whose runs are a typed workflow's, to show what the workflow does. */
export class FactoryShapeQuery extends Query.Service<FactoryShapeQuery>()("workbench/FactoryShape", {
  args: { factoryId: Schema.String },
  success: FactoryShapeSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [DashboardTag, WorkflowsTag],
}) {
  static readonly layer = this.toLayer(({ factoryId }) => api.getLatestWorkflowRun(factoryId));
}

export class CreateQueueCommand extends Command.Service<CreateQueueCommand>()("workbench/CreateQueue", {
  args: cp.queues.createQueue.input.fields,
  success: cp.queues.createQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, QueueTag],
}) {
  static readonly layer = this.toLayer((queue) => api.ask(cp.queues.createQueue, queue));
}

const QUEUE_ACTIONS = { pause: cp.queues.pauseQueue, resume: cp.queues.resumeQueue, drain: cp.queues.drainQueue } as const;

export class QueueActionCommand extends Command.Service<QueueActionCommand>()("workbench/QueueAction", {
  args: {
    queueId: Schema.String,
    action: Schema.Literals(["pause", "resume", "drain"]),
  },
  success: cp.queues.pauseQueue.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, QueueTag],
}) {
  static readonly layer = this.toLayer(({ queueId, action }) => api.ask(QUEUE_ACTIONS[action], { queueId }));
}

export class DrainWorkerCommand extends Command.Service<DrainWorkerCommand>()("workbench/DrainWorker", {
  args: cp.workers.drainWorker.input.fields,
  success: cp.workers.drainWorker.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer((worker) => api.ask(cp.workers.drainWorker, worker));
}

export class AckAlertCommand extends Command.Service<AckAlertCommand>()("workbench/AckAlert", {
  args: cp.studio.acknowledgeAlert.input.fields,
  success: cp.studio.acknowledgeAlert.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag],
}) {
  static readonly layer = this.toLayer((alert) => api.ask(cp.studio.acknowledgeAlert, alert));
}

export class BackupDbCommand extends Command.Service<BackupDbCommand>()("workbench/BackupDb", {
  success: cp.admin.backupDatabase.output,
  error: WorkbenchApiError,
  invalidates: () => [DashboardTag, AuditTag],
}) {
  static readonly layer = this.toLayer(() => api.ask(cp.admin.backupDatabase, {}));
}

export const DashboardQueriesLayer = Layer.mergeAll(
  DashboardQuery.layer,
  FactoryShapeQuery.layer,
  CreateQueueCommand.layer,
  QueueActionCommand.layer,
  DrainWorkerCommand.layer,
  AckAlertCommand.layer,
  BackupDbCommand.layer,
);
