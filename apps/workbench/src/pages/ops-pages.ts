import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { CopyableId } from "@wb/components/shared/copyable-id";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS } from "@wb/domain/table-url-state";
import type { AuditRow, FactoryEventRow, SessionRow } from "@wb/domain/types";
import { fmtDateTime, fmtShortTime } from "@wb/lib/format";
import { AuditLogQuery, EventsLogQuery, RefreshTagsCommand, SessionsListQuery } from "@wb/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "@wb/routes";

const EventsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SearchChanged: { value: Schema.String },
  SortChanged: { key: Schema.String, dir: Schema.Literals(["asc", "desc"]) },
  NextPage: { cursor: Schema.String },
  PrevPage: {},
  OpenRun: { runId: Schema.String },
});

export const EventsPage = Html.component({
  name: "EventsPage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
    type: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ history: Schema.Array(Schema.String) }),
  message: EventsMsg,
  queries: {
    page: {
      query: EventsLogQuery,
      args: ({ props }) => ({
        ...(props.type ? { eventType: props.type } : {}),
        ...(props.cursor ? { cursor: props.cursor } : {}),
      }),
    },
  },
}).make({
  init: () => ({ history: [] }),
  head: () => [Head.title("Events Stream · Factorify")],
  update: ($, msg) =>
    EventsMsg.match(msg, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "events" }).pipe(Command.asNoop)),
      SearchChanged: ({ value }) =>
        $.run(navigateReplace(WorkbenchRoute.Events({ search: mergeUrlSearch($.props, { q: value }) }))),
      SortChanged: ({ key, dir }) =>
        $.run(navigateReplace(WorkbenchRoute.Events({ search: mergeUrlSearch($.props, { sort: key, dir }) }))),
      NextPage: ({ cursor }) =>
        $.evolve({ history: [...$.model.history, $.props.cursor ?? ""] }).run(
          navigatePush(WorkbenchRoute.Events({ search: mergeUrlSearch($.props, { cursor }) })),
        ),
      PrevPage: () => {
        const prev = $.model.history.at(-1) ?? "";
        return $.evolve({ history: $.model.history.slice(0, -1) }).run(
          navigatePush(WorkbenchRoute.Events({ search: mergeUrlSearch($.props, { cursor: prev || null }) })),
        );
      },
      OpenRun: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
    }),
  view: (h, model) => {
    const tableUrl = readTableUrlState(h.props, { sortKey: "ts", sortDir: "desc" });
    return h.div.class("space-y-4").children(
      h.h1.class("text-xl font-semibold tracking-tight").children("Instrumentation Events"),
      QueryView(h, h.queries.page, {
        emptyTitle: "No events logged yet",
        isEmpty: (p) => p.events.length === 0,
        render: (p) => {
          const q = tableUrl.q.trim().toLowerCase();
          const filtered = q
            ? p.events.filter(
                (e) =>
                  e.event_type.toLowerCase().includes(q) ||
                  e.actor.toLowerCase().includes(q) ||
                  (e.run_id ?? "").toLowerCase().includes(q) ||
                  (e.stage_id ?? "").toLowerCase().includes(q),
              )
            : p.events;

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
            rows: filtered,
            rowKey: (e) => e.event_id,
            columns,
            search: {
              value: tableUrl.q,
              placeholder: "Filter by event type, actor, run...",
              onInput: (value) => EventsMsg.SearchChanged({ value }),
            },
            sort: {
              sortKey: tableUrl.sortKey,
              sortDir: tableUrl.sortDir,
              onSort: (key, dir) => EventsMsg.SortChanged({ key, dir }),
            },
            pagination: {
              mode: "cursor",
              shownCount: filtered.length,
              hasPrev: model.history.length > 0,
              hasNext: p.hasMore && Boolean(p.nextCursor),
              onPrev: EventsMsg.PrevPage(),
              onNext: EventsMsg.NextPage({ cursor: p.nextCursor ?? "" }),
            },
          });
        },
      }),
    );
  },
});

const SessionsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SearchChanged: { value: Schema.String },
  SortChanged: { key: Schema.String, dir: Schema.Literals(["asc", "desc"]) },
  PageChanged: { page: Schema.Number },
  PageSizeChanged: { pageSize: Schema.Number },
  OpenSessionInWorkflow: { runId: Schema.String, stageId: Schema.NullOr(Schema.String), sessionId: Schema.String },
});

export const SessionsPage = Html.component({
  name: "SessionsPage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
    runId: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({}),
  message: SessionsMsg,
  queries: {
    sessions: {
      query: SessionsListQuery,
      args: ({ props }) => (props.runId ? { runId: props.runId } : {}),
    },
  },
}).make({
  init: () => ({}),
  head: () => [Head.title("Agent Sessions · Factorify")],
  update: ($, msg) =>
    SessionsMsg.match(msg, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "sessions" }).pipe(Command.asNoop)),
      SearchChanged: ({ value }) =>
        $.run(navigateReplace(WorkbenchRoute.Sessions({ search: mergeUrlSearch($.props, { q: value, page: null }) }))),
      SortChanged: ({ key, dir }) =>
        $.run(navigateReplace(WorkbenchRoute.Sessions({ search: mergeUrlSearch($.props, { sort: key, dir, page: null }) }))),
      PageChanged: ({ page }) =>
        $.run(navigatePush(WorkbenchRoute.Sessions({ search: mergeUrlSearch($.props, { page }) }))),
      PageSizeChanged: ({ pageSize }) =>
        $.run(navigateReplace(WorkbenchRoute.Sessions({ search: mergeUrlSearch($.props, { pageSize, page: null }) }))),
      OpenSessionInWorkflow: ({ runId, stageId, sessionId }) =>
        $.run(
          navigatePush(
            WorkbenchRoute.WorkflowDetail({ params: { runId }, search: { tab: "dag", ...(stageId ? { stage: stageId } : {}), session: sessionId } }),
          ),
        ),
    }),
  view: (h) => {
    const tableUrl = readTableUrlState(h.props, { sortKey: "status", sortDir: "asc", pageSize: 25 });
    return h.div.class("space-y-4").children(
      h.h1.class("text-xl font-semibold tracking-tight").children("Canonical <-> Native Agent Sessions"),
      QueryView(h, h.queries.sessions, {
        emptyTitle: "No agent sessions recorded yet",
        isEmpty: (rows) => rows.length === 0,
        render: (rows) => {
          const q = tableUrl.q.trim().toLowerCase();
          const filtered = q
            ? rows.filter(
                (s) =>
                  s.session_id.toLowerCase().includes(q) ||
                  s.protocol.toLowerCase().includes(q) ||
                  s.provider_id.toLowerCase().includes(q) ||
                  (s.run_id ?? "").toLowerCase().includes(q),
              )
            : rows;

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
            rows: filtered,
            rowKey: (s) => s.session_id,
            columns,
            search: {
              value: tableUrl.q,
              placeholder: "Filter sessions by ID, protocol, provider, run...",
              onInput: (value) => SessionsMsg.SearchChanged({ value }),
            },
            sort: {
              sortKey: tableUrl.sortKey,
              sortDir: tableUrl.sortDir,
              onSort: (key, dir) => SessionsMsg.SortChanged({ key, dir }),
            },
            pagination: {
              mode: "offset",
              page: tableUrl.page,
              pageSize: tableUrl.pageSize,
              totalCount: filtered.length,
              onPageChange: (page) => SessionsMsg.PageChanged({ page }),
              onPageSizeChange: (pageSize) => SessionsMsg.PageSizeChanged({ pageSize }),
            },
          });
        },
      }),
    );
  },
});

const AuditMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SearchChanged: { value: Schema.String },
  SortChanged: { key: Schema.String, dir: Schema.Literals(["asc", "desc"]) },
  NextPage: { cursor: Schema.String },
  PrevPage: {},
});

export const AuditPage = Html.component({
  name: "AuditPage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
  }),
  model: Schema.Struct({ history: Schema.Array(Schema.String) }),
  message: AuditMsg,
  queries: {
    page: {
      query: AuditLogQuery,
      args: ({ props }) => (props.cursor ? { cursor: props.cursor } : {}),
    },
  },
}).make({
  init: () => ({ history: [] }),
  head: () => [Head.title("Audit Log · Factorify")],
  update: ($, msg) =>
    AuditMsg.match(msg, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "audit" }).pipe(Command.asNoop)),
      SearchChanged: ({ value }) =>
        $.run(navigateReplace(WorkbenchRoute.Audit({ search: mergeUrlSearch($.props, { q: value }) }))),
      SortChanged: ({ key, dir }) =>
        $.run(navigateReplace(WorkbenchRoute.Audit({ search: mergeUrlSearch($.props, { sort: key, dir }) }))),
      NextPage: ({ cursor }) =>
        $.evolve({ history: [...$.model.history, $.props.cursor ?? ""] }).run(
          navigatePush(WorkbenchRoute.Audit({ search: mergeUrlSearch($.props, { cursor }) })),
        ),
      PrevPage: () => {
        const prev = $.model.history.at(-1) ?? "";
        return $.evolve({ history: $.model.history.slice(0, -1) }).run(
          navigatePush(WorkbenchRoute.Audit({ search: mergeUrlSearch($.props, { cursor: prev || null }) })),
        );
      },
    }),
  view: (h, model) => {
    const tableUrl = readTableUrlState(h.props, { sortKey: "ts", sortDir: "desc" });
    return h.div.class("space-y-4").children(
      h.h1.class("text-xl font-semibold tracking-tight").children("Immutable Audit Log"),
      QueryView(h, h.queries.page, {
        emptyTitle: "No audit records yet",
        isEmpty: (p) => p.items.length === 0,
        render: (p) => {
          const q = tableUrl.q.trim().toLowerCase();
          const filtered = q
            ? p.items.filter(
                (a) =>
                  a.action.toLowerCase().includes(q) ||
                  a.actor.toLowerCase().includes(q) ||
                  a.resource_id.toLowerCase().includes(q),
              )
            : p.items;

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
            rows: filtered,
            rowKey: (a) => a.id,
            columns,
            search: {
              value: tableUrl.q,
              placeholder: "Filter audit records by action, actor, resource...",
              onInput: (value) => AuditMsg.SearchChanged({ value }),
            },
            sort: {
              sortKey: tableUrl.sortKey,
              sortDir: tableUrl.sortDir,
              onSort: (key, dir) => AuditMsg.SortChanged({ key, dir }),
            },
            pagination: {
              mode: "cursor",
              shownCount: filtered.length,
              hasPrev: model.history.length > 0,
              hasNext: p.hasMore && Boolean(p.nextCursor),
              onPrev: AuditMsg.PrevPage(),
              onNext: AuditMsg.NextPage({ cursor: p.nextCursor ?? "" }),
            },
          });
        },
      }),
    );
  },
});
