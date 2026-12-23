import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer, Schema } from "effect";
import { Command, Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { comparedDays, DateRange } from "@wb/lib/date-range";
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

/** Not one of the tags that events make stale: they come up to once a second, and that is too often to add up a year. */
const OutcomesTag = Query.Tag("outcomes");
const OF = { range: DateRange, timeZone: Schema.String };
/** After how long a range that holds now is asked for again, by the length of its steps. */
const AGAIN_AFTER = { hour: "10 seconds", day: "30 seconds", week: "5 minutes", month: "5 minutes" } as const;

/** What came of the runs in a range, and which range that was. One that is over is asked for once. */
export class OutcomesQuery extends Query.Service<OutcomesQuery>()("workbench/Outcomes", {
  args: OF,
  success: Schema.Struct({ of: Schema.Struct(OF), outcomes: cp.studio.getOutcomes.output }),
  error: WorkbenchApiError,
  staleTime: "Infinity",
  refetchInterval: (result) => {
    if (result._tag === "Failure") return "10 seconds";
    const { by, range, until } = result.value.outcomes;
    return until < range.end ? AGAIN_AFTER[by] : undefined;
  },
  tags: [OutcomesTag],
}) {
  static readonly layer = this.toLayer((of) => {
    const { range, timeZone } = of;
    const compared = comparedDays(range);
    return api
      .ask(cp.studio.getOutcomes, { from: range.from ?? undefined, to: range.to, timeZone, compareFrom: compared?.from, compareTo: compared?.to })
      .pipe(Effect.map((outcomes) => ({ of, outcomes })));
  });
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
  // It is uploaded as well.
  static readonly layer = this.toLayer(() => api.ask(cp.admin.backupDatabase, {}, { minutes: 15 }));
}

/** Reads all of the page again. */
class ReadAgainCommand extends Command.Service<ReadAgainCommand>()("workbench/ReadDashboardAgain", {
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.Never,
  invalidates: () => [DashboardTag, OutcomesTag],
}) {
  static readonly layer = this.toLayer(() => Effect.succeed({ ok: true }));
}

export const readAgain = ReadAgainCommand.make({}).pipe(Command.asNoop);

export const DashboardQueriesLayer = Layer.mergeAll(
  DashboardQuery.layer,
  OutcomesQuery.layer,
  ReadAgainCommand.layer,
  FactoryShapeQuery.layer,
  CreateQueueCommand.layer,
  QueueActionCommand.layer,
  DrainWorkerCommand.layer,
  AckAlertCommand.layer,
  BackupDbCommand.layer,
);
