import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Layer } from "effect";
import { Query } from "effect/ui";
import * as api from "@wb/lib/api-client";
import { WorkbenchApiError } from "@wb/lib/errors";
import { optStr } from "@wb/lib/field-schemas";
import { AuditTag, EventsTag, SessionsTag } from "@wb/lib/tags";

export class EventsLogQuery extends Query.Service<EventsLogQuery>()("workbench/EventsLog", {
  args: { eventType: optStr, cursor: optStr },
  success: cp.events.eventLog.output,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [EventsTag],
}) {
  static readonly layer = this.toLayer(api.listEvents);
}

export class SessionsListQuery extends Query.Service<SessionsListQuery>()("workbench/SessionsList", {
  args: { runId: optStr },
  success: cp.sessions.listSessions.output.fields.sessions,
  error: WorkbenchApiError,
  staleTime: "10 seconds",
  tags: [SessionsTag],
}) {
  static readonly layer = this.toLayer((filter) => Effect.map(api.ask(cp.sessions.listSessions, filter), ({ sessions }) => sessions));
}

export class AuditLogQuery extends Query.Service<AuditLogQuery>()("workbench/AuditLog", {
  args: { cursor: optStr },
  success: cp.studio.listAudit.output,
  error: WorkbenchApiError,
  staleTime: "15 seconds",
  tags: [AuditTag],
}) {
  static readonly layer = this.toLayer(({ cursor }) => api.listAudit(cursor));
}

export const OpsQueriesLayer = Layer.mergeAll(
  EventsLogQuery.layer,
  SessionsListQuery.layer,
  AuditLogQuery.layer,
);
