import {
  Effect,
  Schema,
} from "effect";
import {
  Query,
} from "effect/ui";
import {
  WorkbenchApiError,
} from "@wb/domain/errors";
import {
  ApprovalRowSchema,
  AuditPageSchema,
  BanditsPageDataSchema,
  DashboardSnapshotDataSchema,
  EventsPageSchema,
  FactoryRowSchema,
  FactoryShapeSchema,
  RunDetailDataSchema,
  RunsPageDataSchema,
  SchedulesListDataSchema,
  SessionRowSchema,
  WorkflowHierarchyDataSchema,
} from "@wb/domain/types";
import {
  ControlPlaneClient,
} from "@wb/lib/api-client";
import {
  AnnotateTag,
  AuditTag,
  BanditsTag,
  DashboardTag,
  EventsTag,
  FactoriesTag,
  QueueTag,
  RunDetailTag,
  SchedulesTag,
  SessionsTag,
  WorkflowsTag,
} from "./tags";

const optStr = Schema.optional(Schema.String);
const optBool = Schema.optional(Schema.Boolean);
const optNum = Schema.optional(Schema.Number);

export class DashboardQuery extends Query.Service<DashboardQuery>()("workbench/Dashboard", {
  success: DashboardSnapshotDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [DashboardTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.loadDashboard();
    }),
  );
}


export class SchedulesQuery extends Query.Service<SchedulesQuery>()("workbench/Schedules", {
  success: SchedulesListDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SchedulesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.listSchedules();
    }),
  );
}


export class FactoriesQuery extends Query.Service<FactoriesQuery>()("workbench/Factories", {
  success: Schema.Array(FactoryRowSchema),
  error: WorkbenchApiError,
  staleTime: "1 minute",
  tags: [FactoriesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.listFactories();
    }),
  );
}


/** The latest run of a factory whose runs are a typed workflow's, to show what the workflow does. */
export class FactoryShapeQuery extends Query.Service<FactoryShapeQuery>()("workbench/FactoryShape", {
  args: { factoryId: Schema.String },
  success: FactoryShapeSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [DashboardTag, WorkflowsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ factoryId }) => api.getLatestWorkflowRun(factoryId);
    }),
  );
}


export class ApprovalsQuery extends Query.Service<ApprovalsQuery>()("workbench/Approvals", {
  success: Schema.Array(ApprovalRowSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag, QueueTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return () => api.listApprovals();
    }),
  );
}


export class RunsListQuery extends Query.Service<RunsListQuery>()("workbench/RunsList", {
  args: {
    factoryId: optStr,
    status: optStr,
    bucket: optStr,
    stage: optStr,
    search: optStr,
    cursor: optStr,
    rootsOnly: optBool,
    unannotatedOnly: optBool,
    limit: optNum,
  },
  success: RunsPageDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [WorkflowsTag, QueueTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.listRuns({
          ...(args.factoryId ? { factoryId: args.factoryId } : {}),
          ...(args.status ? { status: args.status } : {}),
          ...(args.bucket ? { bucket: args.bucket } : {}),
          ...(args.stage ? { stage: args.stage } : {}),
          ...(args.search ? { search: args.search } : {}),
          ...(args.cursor ? { cursor: args.cursor } : {}),
          ...(args.rootsOnly !== undefined ? { rootsOnly: args.rootsOnly } : {}),
          ...(args.unannotatedOnly !== undefined ? { unannotatedOnly: args.unannotatedOnly } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
    }),
  );
}


export class WorkflowHierarchyQuery extends Query.Service<WorkflowHierarchyQuery>()(
  "workbench/WorkflowHierarchy",
  {
    args: { runId: Schema.String, sessionId: optStr },
    success: WorkflowHierarchyDataSchema,
    error: WorkbenchApiError,
    staleTime: "5 seconds",
    tags: [RunDetailTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.getWorkflowHierarchy({
          runId: args.runId,
          ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        });
    }),
  );
}


export class RunDetailQuery extends Query.Service<RunDetailQuery>()("workbench/RunDetail", {
  args: { runId: Schema.String },
  success: RunDetailDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [RunDetailTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ runId }) => api.getRunDetail(runId);
    }),
  );
}


export class BanditsQuery extends Query.Service<BanditsQuery>()("workbench/Bandits", {
  args: { factoryId: optStr },
  success: BanditsPageDataSchema,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [BanditsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ factoryId }) => api.loadBandits(factoryId);
    }),
  );
}


export class EventsLogQuery extends Query.Service<EventsLogQuery>()("workbench/EventsLog", {
  args: { eventType: optStr, cursor: optStr },
  success: EventsPageSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [EventsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return (args) =>
        api.listEvents({
          ...(args.eventType ? { eventType: args.eventType } : {}),
          ...(args.cursor ? { cursor: args.cursor } : {}),
        });
    }),
  );
}


export class SessionsListQuery extends Query.Service<SessionsListQuery>()("workbench/SessionsList", {
  args: { runId: optStr },
  success: Schema.Array(SessionRowSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SessionsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ runId }) => api.listSessions(runId);
    }),
  );
}


export class AuditLogQuery extends Query.Service<AuditLogQuery>()("workbench/AuditLog", {
  args: { cursor: optStr },
  success: AuditPageSchema,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [AuditTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ControlPlaneClient;
      return ({ cursor }) => api.listAudit(cursor);
    }),
  );
}

// --- Commands ---
