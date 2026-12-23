import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shared/query-view";
import { CopyableId, CopyIdByName } from "@wb/components/shared/copyable-id";
import { PageHeader } from "@wb/components/shared/page-title";
import { ProviderLogo } from "@wb/components/shared/provider-logo";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { DayAndTime } from "@wb/components/shared/when";
import { Button } from "@wb/components/ui/button";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TableChange, turnPage } from "@wb/lib/table-url-state";
import type { AuditRow, FactoryEventRow, SessionRow } from "@wb/lib/types";
import { AuditLogQuery, EventsLogQuery, SessionsListQuery } from "@wb/features/ops/queries";
import { refresh } from "@wb/lib/queries";
import { navigatePush, navigateTable, runHref, WorkbenchRoute } from "@wb/lib/routes";

const EventsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  TableChanged: { change: TableChange },
  PageTurned: { next: Schema.NullOr(Schema.String) },
});

/** The id of a run, as a link to it, and under it the step that a row is about. */
const RunLink = <Msg>(h: Html.H<Msg>, runId: string, stageId: string | null) =>
  h.div.children(
    h.a.attr("href", runHref(runId)).class("rounded-sm font-mono text-[11px] whitespace-nowrap text-sky-400 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring").children(runId),
    stageId ? h.div.class("text-muted-foreground").children(stageId) : null,
  );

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
              id: "event_type",
              header: "Event",
              sortValue: (e) => e.event_type,
              cellClass: "font-mono",
              render: (e) => e.event_type,
            },
            { id: "actor", header: "By", sortValue: (e) => e.actor, render: (e) => e.actor },
            {
              id: "run",
              header: "Run",
              sortValue: (e) => e.run_id,
              render: ({ run_id: runId, stage_id: stageId }) => (runId ? RunLink(h, runId, stageId) : null),
            },
            { id: "payload", header: "Details", long: true, cellClass: "font-mono text-[11px] text-muted-foreground wrap-anywhere", render: (e) => e.payload_json },
            { id: "ts", header: "When", sortValue: (e) => e.occurred_at, cellClass: "text-muted-foreground", render: (e) => DayAndTime(h, e.occurred_at) },
          ];

          return DataTable(h, {
            rows: p.events,
            rowKey: (e) => e.event_id,
            noun: "event",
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
        $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: { ...(stageId ? { stage: stageId } : {}), session: sessionId } }))),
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
              header: "Session",
              sortValue: (s) => s.session_id,
              render: (s) =>
                h.div.class("flex flex-col items-start gap-0.5").children(
                  CopyableId(h, s.session_id),
                  s.native_session_id ? CopyIdByName(h, s.native_session_id, "Agent's own id") : null,
                ),
            },
            {
              id: "protocol",
              header: "Agent",
              sortValue: (s) => `${s.protocol}:${s.provider_id}`,
              render: ({ protocol, provider_id: providerId }) =>
                h.div.class("flex items-start gap-2").children(
                  ProviderLogo(h, { protocol, name: providerId }, { class: "mt-0.5" }),
                  h.div.class("min-w-0").children(providerId, h.div.class("text-muted-foreground").children(protocol)),
                ),
            },
            {
              id: "status",
              header: "Status",
              sortValue: (s) => s.status,
              render: (s) => StatusBadge(h, s.status),
            },
            {
              id: "run",
              header: "Run",
              sortValue: (s) => s.run_id,
              render: ({ run_id: runId, stage_id: stageId }) => (runId ? RunLink(h, runId, stageId) : null),
            },
            { id: "used", header: "Last used", sortValue: (s) => s.updated_at, cellClass: "text-muted-foreground", render: (s) => DayAndTime(h, s.updated_at) },
            {
              id: "thread",
              header: "What to do",
              headerHidden: true,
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
                      .children("Open thread")
                  : null,
            },
          ];

          return DataTable(h, {
            rows,
            rowKey: (s) => s.session_id,
            noun: "session",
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
            { id: "action", header: "Action", sortValue: (a) => a.action, cellClass: "font-mono", render: (a) => a.action },
            { id: "actor", header: "By", sortValue: (a) => a.actor, render: (a) => a.actor },
            {
              id: "resource",
              header: "Of what",
              sortValue: (a) => `${a.resource_type}:${a.resource_id}`,
              cellClass: "font-mono text-[11px] text-muted-foreground wrap-anywhere",
              render: (a) => `${a.resource_type}:${a.resource_id}`,
            },
            { id: "ts", header: "When", sortValue: (a) => a.created_at, cellClass: "text-muted-foreground", render: (a) => DayAndTime(h, a.created_at) },
          ];

          return DataTable(h, {
            rows: p.items,
            rowKey: (a) => a.id,
            noun: "record",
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
