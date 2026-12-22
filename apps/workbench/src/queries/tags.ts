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

const SCOPE_TAG = {
  dashboard: DashboardTag,
  workflows: WorkflowsTag,
  "run-detail": RunDetailTag,
  queue: QueueTag,
  annotate: AnnotateTag,
  bandits: BanditsTag,
  events: EventsTag,
  sessions: SessionsTag,
  audit: AuditTag,
};

/** The cached queries a Refresh button, poll or live event makes stale. Some lists go stale only with "all". */
export const tagsForRefreshScope = (scope: (typeof REFRESH_SCOPES)[number]) =>
  scope === "all"
    ? [...Object.values(SCOPE_TAG), FactoriesTag, SchedulesTag, ProvidersTag, WebhooksTag, BenchmarksTag]
    : [SCOPE_TAG[scope]];
