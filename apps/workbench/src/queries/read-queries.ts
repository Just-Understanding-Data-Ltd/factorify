import { AnnotationVerdictSchema, ComparisonSchema, ContestSchema, ReviewSubjectSchema } from "@factorify/sdk/protocol";
import { Layer, Schema } from "effect";
import { Query } from "effect/ui";
import { WorkbenchApiError } from "@wb/domain/errors";
import {
  AnnotationsPageSchema,
  ApprovalRowSchema,
  AuditPageSchema,
  BanditsPageDataSchema,
  DashboardSnapshotDataSchema,
  EventsPageSchema,
  FactoryRowSchema,
  FactoryShapeSchema,
  RunsPageDataSchema,
  SchedulesListDataSchema,
  SessionRowSchema,
  WorkflowHierarchyDataSchema,
} from "@wb/domain/types";
import { ControlPlaneClient } from "@wb/lib/api-client";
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
import { optBool, optNum, optStr } from "@wb/domain/field-schemas";

export class DashboardQuery extends Query.Service<DashboardQuery>()("workbench/Dashboard", {
  success: DashboardSnapshotDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [DashboardTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => () => api.loadDashboard()));
}

export class SchedulesQuery extends Query.Service<SchedulesQuery>()("workbench/Schedules", {
  success: SchedulesListDataSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SchedulesTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => () => api.listSchedules()));
}

export class FactoriesQuery extends Query.Service<FactoriesQuery>()("workbench/Factories", {
  success: Schema.Array(FactoryRowSchema),
  error: WorkbenchApiError,
  staleTime: "1 minute",
  tags: [FactoriesTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => () => api.listFactories()));
}

/** The latest run of a factory whose runs are a typed workflow's, to show what the workflow does. */
export class FactoryShapeQuery extends Query.Service<FactoryShapeQuery>()("workbench/FactoryShape", {
  args: { factoryId: Schema.String },
  success: FactoryShapeSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [DashboardTag, WorkflowsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId }) => api.getLatestWorkflowRun(factoryId)));
}

export class ApprovalsQuery extends Query.Service<ApprovalsQuery>()("workbench/Approvals", {
  success: Schema.Array(ApprovalRowSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag, QueueTag, DashboardTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => () => api.listApprovals()));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.listRuns));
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
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.getWorkflowHierarchy));
}

/** Everything a person needs to judge a run. */
export class ReviewQuery extends Query.Service<ReviewQuery>()("workbench/Review", {
  args: { runId: Schema.String },
  success: ReviewSubjectSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [RunDetailTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ runId }) => api.getReview(runId)));
}

/** Two results side by side. Which is which is in it once somebody has answered. */
export class ComparisonQuery extends Query.Service<ComparisonQuery>()("workbench/Comparison", {
  args: { comparisonId: Schema.String },
  success: ComparisonSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [RunDetailTag, AnnotateTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ comparisonId }) => api.getComparison(comparisonId)));
}

/** How often each arm and version was preferred over another. */
export class ContestsQuery extends Query.Service<ContestsQuery>()("workbench/Contests", {
  args: { factoryId: optStr },
  success: Schema.Array(ContestSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId }) => api.listContests(factoryId)));
}

/** What people said about runs, of all factories unless one is picked. */
export class AnnotationsQuery extends Query.Service<AnnotationsQuery>()("workbench/Annotations", {
  args: { factoryId: optStr, runId: optStr, verdict: Schema.optional(AnnotationVerdictSchema), tag: optStr, search: optStr, cursor: optStr, limit: optStr },
  success: AnnotationsPageSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [AnnotateTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.listAnnotations));
}

export class BanditsQuery extends Query.Service<BanditsQuery>()("workbench/Bandits", {
  args: { factoryId: optStr },
  success: BanditsPageDataSchema,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [BanditsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ factoryId }) => api.loadBandits(factoryId)));
}

export class EventsLogQuery extends Query.Service<EventsLogQuery>()("workbench/EventsLog", {
  args: { eventType: optStr, cursor: optStr },
  success: EventsPageSchema,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [EventsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => api.listEvents));
}

export class SessionsListQuery extends Query.Service<SessionsListQuery>()("workbench/SessionsList", {
  args: { runId: optStr },
  success: Schema.Array(SessionRowSchema),
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SessionsTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ runId }) => api.listSessions(runId)));
}

export class AuditLogQuery extends Query.Service<AuditLogQuery>()("workbench/AuditLog", {
  args: { cursor: optStr },
  success: AuditPageSchema,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [AuditTag],
}) {
  static readonly layer = this.toLayer(ControlPlaneClient.useSync((api) => ({ cursor }) => api.listAudit(cursor)));
}

export const ReadQueriesLayer = Layer.mergeAll(
  DashboardQuery.layer,
  SchedulesQuery.layer,
  FactoriesQuery.layer,
  FactoryShapeQuery.layer,
  ApprovalsQuery.layer,
  RunsListQuery.layer,
  WorkflowHierarchyQuery.layer,
  ReviewQuery.layer,
  ComparisonQuery.layer,
  ContestsQuery.layer,
  AnnotationsQuery.layer,
  BanditsQuery.layer,
  EventsLogQuery.layer,
  SessionsListQuery.layer,
  AuditLogQuery.layer,
);
