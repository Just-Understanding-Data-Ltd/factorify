import { Clock, Schema, Stream } from "effect";
import { Head, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shared/query-view";
import { PageHeader } from "@wb/components/shared/page-title";
import { DayAndTime } from "@wb/components/shared/when";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TableChange, turnPage } from "@wb/lib/table-url-state";
import type { AuditRow, FactoryEventRow, ListedSessionRow } from "@wb/lib/types";
import { AuditLogQuery, EventsLogQuery, SessionsListQuery } from "@wb/features/ops/queries";
import { sessionColumns, sessionWords } from "@wb/features/ops/session-rows";
import { refresh } from "@wb/lib/queries";
import { navigatePush, navigateTable, openConversation, openRun, runHref, WorkbenchRoute } from "@wb/lib/routes";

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
            search: { placeholder: "Search by event, run or who did it", words: (e) => [e.event_type, e.actor, e.run_id, e.stage_id] },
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
  /** The clock went on, so that the times stay true. */
  Ticked: { now: Schema.Number },
  Refresh: {},
  TableChanged: { change: TableChange },
  Opened: { runId: Schema.NullOr(Schema.String), stageId: Schema.NullOr(Schema.String), sessionId: Schema.String },
  OpenedRun: { runId: Schema.String },
});

export const SessionsPage = Html.component({
  name: "SessionsPage",
  props: WorkbenchRoute.cases.Sessions.fields.search,
  /** Null until the clock was read. */
  model: Schema.Struct({ now: Schema.NullOr(Schema.Number) }),
  message: SessionsMsg,
  queries: {
    sessions: { query: SessionsListQuery, args: ({ props }) => ({ runId: props.runId }) },
  },
}).make({
  init: () => ({ now: null }),
  head: () => [Head.title("Agent sessions · Factorify")],
  subscriptions: () => [
    Subscription.make(
      "workbench/SessionsClock",
      Stream.tick("5 seconds").pipe(Stream.mapEffect(() => Clock.currentTimeMillis), Stream.map((now) => SessionsMsg.Ticked({ now }))),
    ),
  ],
  update: ($, msg) =>
    SessionsMsg.match(msg, {
      Ticked: ({ now }) => $.evolve({ now }),
      Refresh: () => $.run(refresh("sessions")),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Sessions({ search: mergeUrlSearch($.props, change.search) }))),
      // One without a run has no page that could show it.
      Opened: ({ runId, stageId, sessionId }) => (runId === null ? $.model : $.run(openConversation({ runId, stageId, sessionId }))),
      OpenedRun: ({ runId }) => $.run(openRun(runId)),
    }),
  view: (h, { now }) => {
    const opened = ({ run_id: runId, stage_id: stageId, session_id: sessionId }: ListedSessionRow) => SessionsMsg.Opened({ runId, stageId, sessionId });
    return h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Agent sessions",
        // The control plane answers no more than these, unless it is asked for the sessions of one run.
        text: h.props.runId ? `The sessions of the run ${h.props.runId}.` : "The 100 sessions that were used last.",
        onRefresh: SessionsMsg.Refresh(),
      }),
      QueryView(h, h.queries.sessions, {
        errorTitle: "The sessions can't be read",
        onRetry: SessionsMsg.Refresh(),
        emptyTitle: "No agent has worked yet",
        emptyDescription: "A session begins when a step of a run asks an agent.",
        isEmpty: (rows) => rows.length === 0,
        render: (rows) =>
          DataTable(h, {
            rows,
            rowKey: (session) => session.session_id,
            noun: "session",
            columns: sessionColumns(h, { now, onOpen: opened, onOpenRun: (runId) => SessionsMsg.OpenedRun({ runId }) }),
            onRowClick: opened,
            search: { placeholder: "Search by step, run or agent", words: sessionWords },
            url: readTableUrlState(h.props, "used"),
            onChange: (change) => SessionsMsg.TableChanged({ change }),
          }),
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
            search: { placeholder: "Search by action, id or who did it", words: (a) => [a.action, a.actor, a.resource_id] },
            url: readTableUrlState(h.props, "ts"),
            onChange: (change) => AuditMsg.TableChanged({ change }),
            cursor: { history: model.history, page: p, onTurn: (next) => AuditMsg.PageTurned({ next }) },
          });
        },
      }),
    );
  },
});
