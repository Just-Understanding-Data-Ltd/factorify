import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shared/query-view";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { PageHeader } from "@wb/components/shared/page-title";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TableChange, turnPage } from "@wb/lib/table-url-state";
import type { AuditRow, FactoryEventRow, SessionRow } from "@wb/lib/types";
import { fmtDateTime, fmtShortTime } from "@wb/lib/format";
import { AuditLogQuery, EventsLogQuery, SessionsListQuery } from "@wb/features/ops/queries";
import { refresh } from "@wb/lib/queries";
import { navigatePush, navigateTable, openRun, WorkbenchRoute } from "@wb/lib/routes";

const EventsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  TableChanged: { change: TableChange },
  PageTurned: { next: Schema.NullOr(Schema.String) },
  OpenRun: { runId: Schema.String },
});

export const EventsPage = Html.component({
  name: "EventsPage",
  props: WorkbenchRoute.cases.Events.fields.search,
  model: Schema.Struct({ history: Schema.Array(Schema.String) }),
  message: EventsMsg,
  queries: {
    page: { query: EventsLogQuery, args: ({ props }) => ({ eventType: props.type, cursor: props.cursor }) },
  },
}).make({
  init: () => ({ history: [] }),
  head: () => [Head.title("Events Stream · Factorify")],
  update: ($, msg) =>
    EventsMsg.match(msg, {
      Refresh: () => $.run(refresh("events")),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Events({ search: mergeUrlSearch($.props, change.search) }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.history, $.props.cursor, next);
        return $.evolve({ history }).run(navigatePush(WorkbenchRoute.Events({ search: mergeUrlSearch($.props, { cursor }) })));
      },
      OpenRun: ({ runId }) => $.run(openRun(runId)),
    }),
  view: (h, model) => {
    return h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Events",
        text: h.props.type ? `Only ${h.props.type}.` : "What the control plane, its workers and people did, the newest first.",
        onRefresh: EventsMsg.Refresh(),
      }),
      QueryView(h, h.queries.page, {
        onRetry: EventsMsg.Refresh(),
        emptyTitle: "No events logged yet",
        isEmpty: (p) => p.events.length === 0,
        render: (p) => {
          const columns: ReadonlyArray<DataTableColumn<FactoryEventRow, typeof EventsMsg.Type>> = [
            {
              id: "ts",
              header: "Time",
              sortValue: (e) => e.occurred_at,
              cellClass: "font-mono text-xs text-muted-foreground",
              render: (e) => fmtShortTime(e.occurred_at),
            },
            {
              id: "event_type",
              header: "Event Type",
              sortValue: (e) => e.event_type,
              render: (e) => Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(e.event_type),
            },
            {
              id: "actor",
              header: "Actor",
              sortValue: (e) => e.actor,
              cellClass: "font-mono text-xs",
              render: (e) => e.actor,
            },
            {
              id: "run",
              header: "Run / Step",
              sortValue: (e) => e.run_id ?? "",
              render: ({ run_id: runId, stage_id: stageId }) =>
                runId
                  ? h.button
                      .attr("type", "button")
                      .class("font-mono text-xs text-sky-400 hover:underline truncate max-w-[220px]")
                      .on("click", () => EventsMsg.OpenRun({ runId }))
                      .children(`${runId}${stageId ? ` / ${stageId}` : ""}`)
                  : h.span.class("font-mono text-xs text-muted-foreground").children("-"),
            },
            {
              id: "payload",
              header: "Payload",
              cellClass: "font-mono text-[11px] text-muted-foreground max-w-[300px] truncate",
              render: (e) => e.payload_json,
            },
          ];

          return DataTable(h, {
            rows: p.events,
            rowKey: (e) => e.event_id,
            columns,
            search: { placeholder: "Filter by event type, actor, run...", words: (e) => [e.event_type, e.actor, e.run_id, e.stage_id] },
            url: readTableUrlState(h.props, "ts"),
            onChange: (change) => EventsMsg.TableChanged({ change }),
            cursor: { history: model.history, page: p, onTurn: (next) => EventsMsg.PageTurned({ next }) },
          });
        },
      }),
    );
  },
});

const SessionsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  TableChanged: { change: TableChange },
  OpenSessionInWorkflow: { runId: Schema.String, stageId: Schema.NullOr(Schema.String), sessionId: Schema.String },
});

export const SessionsPage = Html.component({
  name: "SessionsPage",
  props: WorkbenchRoute.cases.Sessions.fields.search,
  model: Schema.Struct({}),
  message: SessionsMsg,
  queries: {
    sessions: { query: SessionsListQuery, args: ({ props }) => ({ runId: props.runId }) },
  },
}).make({
  init: () => ({}),
  head: () => [Head.title("Agent Sessions · Factorify")],
  update: ($, msg) =>
    SessionsMsg.match(msg, {
      Refresh: () => $.run(refresh("sessions")),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Sessions({ search: mergeUrlSearch($.props, change.search) }))),
      OpenSessionInWorkflow: ({ runId, stageId, sessionId }) =>
        $.run(
          navigatePush(
            WorkbenchRoute.WorkflowDetail({ params: { runId }, search: { tab: "dag", ...(stageId ? { stage: stageId } : {}), session: sessionId } }),
          ),
        ),
    }),
  view: (h) => {
    return h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Agent Sessions",
        // The control plane answers no more than these, unless it is asked for the sessions of one run.
        text: h.props.runId ? `The sessions of the run ${h.props.runId}.` : "The 100 sessions that were used last.",
        onRefresh: SessionsMsg.Refresh(),
      }),
      QueryView(h, h.queries.sessions, {
        onRetry: SessionsMsg.Refresh(),
        emptyTitle: "No agent sessions recorded yet",
        isEmpty: (rows) => rows.length === 0,
        render: (rows) => {
          const columns: ReadonlyArray<DataTableColumn<SessionRow, typeof SessionsMsg.Type>> = [
            {
              id: "session_id",
              header: "Canonical Session",
              sortValue: (s) => s.session_id,
              render: (s) => CopyableId(h, s.session_id),
            },
            {
              id: "native_id",
              header: "Native ID",
              sortValue: (s) => s.native_session_id ?? "",
              render: (s) =>
                s.native_session_id
                  ? CopyableId(h, s.native_session_id)
                  : h.span.class("text-xs text-muted-foreground").children("pending"),
            },
            {
              id: "protocol",
              header: "Protocol / Provider",
              sortValue: (s) => `${s.protocol}:${s.provider_id}`,
              cellClass: "font-mono text-xs",
              render: (s) => `${s.protocol} · ${s.provider_id}`,
            },
            {
              id: "status",
              header: "Status",
              sortValue: (s) => s.status,
              render: (s) => StatusBadge(h, s.status),
            },
            {
              id: "run",
              header: "Run / Step",
              sortValue: (s) => s.run_id ?? "",
              cellClass: "font-mono text-xs text-muted-foreground max-w-[220px] truncate",
              render: (s) => [s.run_id ?? "-", ...(s.stage_id ? [s.stage_id] : [])].join(" / "),
            },
            {
              id: "thread",
              header: "Thread",
              align: "right",
              render: ({ run_id: runId, stage_id: stageId, session_id: sessionId }) =>
                runId
                  ? Button(h, { variant: "outline", size: "xs" })
                      .on("click", () =>
                        SessionsMsg.OpenSessionInWorkflow({
                          runId,
                          stageId,
                          sessionId,
                        }),
                      )
                      .children("Open Thread")
                  : null,
            },
          ];

          return DataTable(h, {
            rows,
            rowKey: (s) => s.session_id,
            columns,
            search: { placeholder: "Filter sessions by ID, protocol, provider, run...", words: (s) => [s.session_id, s.protocol, s.provider_id, s.run_id] },
            url: readTableUrlState(h.props, "status", "asc"),
            onChange: (change) => SessionsMsg.TableChanged({ change }),
          });
        },
      }),
    );
  },
});

const AuditMsg = UiSchema.TaggedEnum({
  Refresh: {},
  TableChanged: { change: TableChange },
  PageTurned: { next: Schema.NullOr(Schema.String) },
});

export const AuditPage = Html.component({
  name: "AuditPage",
  props: WorkbenchRoute.cases.Audit.fields.search,
  model: Schema.Struct({ history: Schema.Array(Schema.String) }),
  message: AuditMsg,
  queries: {
    page: { query: AuditLogQuery, args: ({ props }) => ({ cursor: props.cursor }) },
  },
}).make({
  init: () => ({ history: [] }),
  head: () => [Head.title("Audit Log · Factorify")],
  update: ($, msg) =>
    AuditMsg.match(msg, {
      Refresh: () => $.run(refresh("audit")),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Audit({ search: mergeUrlSearch($.props, change.search) }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.history, $.props.cursor, next);
        return $.evolve({ history }).run(navigatePush(WorkbenchRoute.Audit({ search: mergeUrlSearch($.props, { cursor }) })));
      },
    }),
  view: (h, model) => {
    return h.div.class("space-y-4").children(
      PageHeader(h, { title: "Audit Log", text: "What was changed and by whom, the newest first. Nothing in it can be changed.", onRefresh: AuditMsg.Refresh() }),
      QueryView(h, h.queries.page, {
        onRetry: AuditMsg.Refresh(),
        emptyTitle: "No audit records yet",
        isEmpty: (p) => p.items.length === 0,
        render: (p) => {
          const columns: ReadonlyArray<DataTableColumn<AuditRow, typeof AuditMsg.Type>> = [
            {
              id: "ts",
              header: "Timestamp",
              sortValue: (a) => a.created_at,
              cellClass: "font-mono text-xs text-muted-foreground",
              render: (a) => fmtDateTime(a.created_at),
            },
            {
              id: "actor",
              header: "Actor",
              sortValue: (a) => a.actor,
              cellClass: "font-mono text-xs",
              render: (a) => a.actor,
            },
            {
              id: "action",
              header: "Action",
              sortValue: (a) => a.action,
              render: (a) => Badge(h, { variant: "outline", class: "font-mono text-[11px]" }).children(a.action),
            },
            {
              id: "resource",
              header: "Resource",
              sortValue: (a) => `${a.resource_type}:${a.resource_id}`,
              cellClass: "font-mono text-xs max-w-[280px] truncate",
              render: (a) => `${a.resource_type}:${a.resource_id}`,
            },
          ];

          return DataTable(h, {
            rows: p.items,
            rowKey: (a) => a.id,
            columns,
            search: { placeholder: "Filter audit records by action, actor, resource...", words: (a) => [a.action, a.actor, a.resource_id] },
            url: readTableUrlState(h.props, "ts"),
            onChange: (change) => AuditMsg.TableChanged({ change }),
            cursor: { history: model.history, page: p, onTurn: (next) => AuditMsg.PageTurned({ next }) },
          });
        },
      }),
    );
  },
});
