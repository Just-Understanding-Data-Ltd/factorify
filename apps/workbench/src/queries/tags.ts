import { Query } from "effect/ui";

export const DashboardTag = Query.Tag("dashboard");
export const WorkflowsTag = Query.Tag("workflows");
export const RunDetailTag = Query.Tag("run-detail");
export const QueueTag = Query.Tag("queue");
export const AnnotateTag = Query.Tag("annotate");
export const BanditsTag = Query.Tag("bandits");
export const EventsTag = Query.Tag("events");
export const SessionsTag = Query.Tag("sessions");
export const AuditTag = Query.Tag("audit");
export const FactoriesTag = Query.Tag("factories");
export const SchedulesTag = Query.Tag("workbench/schedules");

export const ProvidersTag = Query.Tag("workbench/providers");

export const WebhooksTag = Query.Tag("workbench/webhooks");
export const BenchmarksTag = Query.Tag("workbench/benchmarks");

export const REFRESH_SCOPES = [
  "dashboard",
  "workflows",
  "run-detail",
  "queue",
  "annotate",
  "bandits",
  "events",
  "sessions",
  "audit",
  "all",
] as const;
export type RefreshTagsScope = (typeof REFRESH_SCOPES)[number];

/** The cached queries a Refresh button, poll or live event makes stale. */
export const tagsForRefreshScope = (scope: RefreshTagsScope) => {
  switch (scope) {
    case "dashboard": return [DashboardTag];
    case "workflows": return [WorkflowsTag];
    case "run-detail": return [RunDetailTag];
    case "queue": return [QueueTag];
    case "annotate": return [AnnotateTag];
    case "bandits": return [BanditsTag];
    case "events": return [EventsTag];
    case "sessions": return [SessionsTag];
    case "audit": return [AuditTag];
    // Every cached query, including the factories, schedules, providers, webhooks and
    // benchmarks lists that have no scope of their own.
    default: return [
      DashboardTag,
      WorkflowsTag,
      RunDetailTag,
      QueueTag,
      AnnotateTag,
      BanditsTag,
      EventsTag,
      SessionsTag,
      AuditTag,
      FactoriesTag,
      SchedulesTag,
      ProvidersTag,
      WebhooksTag,
      BenchmarksTag,
    ];
  }
};
