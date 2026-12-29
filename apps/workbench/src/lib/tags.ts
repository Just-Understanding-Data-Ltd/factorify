import { Schema, Struct } from "effect";
import { Query } from "effect/ui";

export const DashboardTag = Query.Tag("dashboard");
export const WorkflowsTag = Query.Tag("workflows");
export const RunDetailTag = Query.Tag("run-detail");
export const ConversationTag = Query.Tag("conversation");
export const QueueTag = Query.Tag("queue");
export const AnnotateTag = Query.Tag("annotate");
export const BanditsTag = Query.Tag("bandits");
export const EventsTag = Query.Tag("events");
export const SessionsTag = Query.Tag("sessions");
export const AuditTag = Query.Tag("audit");
export const FactoriesTag = Query.Tag("factories");
export const SupervisorTag = Query.Tag("supervisor");
export const NotificationsTag = Query.Tag("notifications");
export const SchedulesTag = Query.Tag("workbench/schedules");
export const ProvidersTag = Query.Tag("workbench/providers");
export const WebhooksTag = Query.Tag("workbench/webhooks");
export const BenchmarksTag = Query.Tag("workbench/benchmarks");
export const WorkspacesTag = Query.Tag("workbench/workspaces");
export const OutboundWebhooksTag = Query.Tag("workbench/outbound-webhooks");

const SCOPE_TAGS = {
  dashboard: DashboardTag,
  workflows: WorkflowsTag,
  "run-detail": RunDetailTag,
  conversation: ConversationTag,
  queue: QueueTag,
  annotate: AnnotateTag,
  bandits: BanditsTag,
  events: EventsTag,
  sessions: SessionsTag,
  audit: AuditTag,
  factories: FactoriesTag,
  supervisor: SupervisorTag,
  notifications: NotificationsTag,
  schedules: SchedulesTag,
  providers: ProvidersTag,
  webhooks: WebhooksTag,
  benchmarks: BenchmarksTag,
  workspaces: WorkspacesTag,
  "outbound-webhooks": OutboundWebhooksTag,
};

export const RefreshScope = Schema.Literals([...Struct.keys(SCOPE_TAGS), "all"]);
export type RefreshScope = typeof RefreshScope.Type;

/** The cached queries a Refresh button, poll or live event makes stale. */
export const tagsForRefreshScope = (scope: RefreshScope) => (scope === "all" ? Object.values(SCOPE_TAGS) : [SCOPE_TAGS[scope]]);
