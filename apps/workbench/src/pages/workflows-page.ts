import { Schedule, Schema, Stream } from "effect";
import { RUN_STATUSES } from "@wb/domain/run-status";
import { Command, Head, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS } from "@wb/domain/table-url-state";
import type { RunRow } from "@wb/domain/types";
import { fmtDateTime, fmtDuration, fmtUsd } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, RefreshCcwIcon } from "@wb/lib/icons";
import { FactoriesQuery, RefreshTagsCommand, RunsListQuery } from "@wb/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "@wb/routes";

const WorkflowsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  FilterFactory: { value: Schema.String },
  FilterStatus: { value: Schema.String },
  SearchInput: { value: Schema.String },
  ToggleRootsOnly: {},
  ToggleAutoRefresh: {},
  SortChanged: { key: Schema.String, dir: Schema.Literals(["asc", "desc"]) },
  NextPage: { cursor: Schema.String },
  PrevPage: {},
  OpenWorkflow: { runId: Schema.String },
  OpenAnnotate: { runId: Schema.String },
});

export const WorkflowsPage = Html.component({
  name: "WorkflowsPage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
    factory: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    rootsOnly: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    cursorHistory: Schema.Array(Schema.String),
    autoRefresh: Schema.Boolean,
  }),
  message: WorkflowsMsg,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    runs: {
      query: RunsListQuery,
      args: ({ props }) => ({
        ...(props.factory ? { factoryId: props.factory } : {}),
        ...(props.status ? { status: props.status } : {}),
        ...(props.q ? { search: props.q } : {}),
        ...(props.cursor ? { cursor: props.cursor } : {}),
        ...(props.rootsOnly === "true" ? { rootsOnly: true } : {}),
        limit: 30,
      }),
    },
  },
}).make({
  init: () => ({
    cursorHistory: [],
    autoRefresh: true,
  }),
  head: () => [Head.title("Workflows · Factorify")],
  subscriptions: ({ model }) =>
    model.autoRefresh
      ? [
          Subscription.make(
            "workbench/WorkflowsAutoRefresh",
            Stream.fromSchedule(Schedule.spaced("5 seconds")).pipe(
              Stream.map(() => WorkflowsMsg.Refresh()),
            ),
          ),
        ]
      : [],
  update: ($, message) =>
    WorkflowsMsg.match(message, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "workflows" }).pipe(Command.asNoop)),
      FilterFactory: ({ value }) =>
        $.evolve({ cursorHistory: [] }).run(
          navigatePush(
            WorkbenchRoute.Workflows({
              search: {
                ...(value ? { factory: value } : {}),
                ...($.props.status ? { status: $.props.status } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                ...($.props.rootsOnly ? { rootsOnly: $.props.rootsOnly } : {}),
              },
            }),
          ),
        ),
      FilterStatus: ({ value }) =>
        $.evolve({ cursorHistory: [] }).run(
          navigatePush(
            WorkbenchRoute.Workflows({
              search: {
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...(value ? { status: value } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                ...($.props.rootsOnly ? { rootsOnly: $.props.rootsOnly } : {}),
              },
            }),
          ),
        ),
      SearchInput: ({ value }) =>
        $.evolve({ cursorHistory: [] }).run(
          navigateReplace(
            WorkbenchRoute.Workflows({
              search: {
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.status ? { status: $.props.status } : {}),
                ...(value.trim() ? { q: value.trim() } : {}),
                ...($.props.rootsOnly ? { rootsOnly: $.props.rootsOnly } : {}),
              },
            }),
          ),
        ),
      ToggleRootsOnly: () =>
        $.evolve({ cursorHistory: [] }).run(
          navigatePush(
            WorkbenchRoute.Workflows({
              search: {
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.status ? { status: $.props.status } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                ...($.props.rootsOnly === "true" ? {} : { rootsOnly: "true" }),
              },
            }),
          ),
        ),
      NextPage: ({ cursor }) =>
        $.evolve({ cursorHistory: [...$.model.cursorHistory, $.props.cursor ?? ""] }).run(
          navigatePush(
            WorkbenchRoute.Workflows({
              search: {
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.status ? { status: $.props.status } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                ...($.props.rootsOnly ? { rootsOnly: $.props.rootsOnly } : {}),
                cursor,
              },
            }),
          ),
        ),
      PrevPage: () => {
        const prev = $.model.cursorHistory.at(-1) ?? "";
        return $.evolve({ cursorHistory: $.model.cursorHistory.slice(0, -1) }).run(
          navigatePush(
            WorkbenchRoute.Workflows({
              search: {
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.status ? { status: $.props.status } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                ...($.props.rootsOnly ? { rootsOnly: $.props.rootsOnly } : {}),
                ...(prev ? { cursor: prev } : {}),
              },
            }),
          ),
        );
      },
      ToggleAutoRefresh: () => $.evolve({ autoRefresh: !$.model.autoRefresh }),
      SortChanged: ({ key, dir }) =>
        $.run(
          navigateReplace(
            WorkbenchRoute.Workflows({
              search: mergeUrlSearch($.props, { sort: key, dir }),
            }),
          ),
        ),
      OpenWorkflow: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      OpenAnnotate: ({ runId }) => $.run(navigatePush(WorkbenchRoute.AnnotateRun({ params: { runId }, search: {} }))),
    }),
  view: (h, model) => {
    const tableUrl = readTableUrlState(h.props, { sortKey: "started", sortDir: "desc" });
    const factories = h.queries.factories._tag === "Success" ? h.queries.factories.value : [];
    const rootsOnly = h.props.rootsOnly === "true";

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-3").children(
        h.div.class("space-y-0.5").children(
          h.h1.class("text-xl font-semibold tracking-tight flex items-center gap-2").children(
            Icon(h, GitBranchIcon, { class: "size-5 text-sky-400" }),
            "Workflows",
          ),
          h.p.class("text-xs text-muted-foreground").children(
            "Temporal-style workflow execution list. Open any run to inspect Sub-Workflows, Activities, Timeline, Event History, DAG Graph, and Agent Threads.",
          ),
        ),
        h.div.class("flex items-center gap-1.5").children(
          Button(h, { variant: model.autoRefresh ? "secondary" : "outline", size: "xs" })
            .on("click", () => WorkflowsMsg.ToggleAutoRefresh())
            .children(model.autoRefresh ? "Auto 5s: On" : "Auto 5s: Off"),
          Button(h, { variant: "outline", size: "xs" })
            .on("click", () => WorkflowsMsg.Refresh())
            .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
        ),
      ),

      Card(h, { size: "sm", class: "bg-zinc-950/80" }).children(
        CardContent(h, { class: "flex flex-wrap items-center gap-2" }).children(
          Input(h, {
            class: "h-8 flex-1 min-w-[180px] text-xs",
            props: { value: h.props.q ?? "" },
            onUpdate: ({ value }) => WorkflowsMsg.SearchInput({ value }),
          }).attr("placeholder", "Search Run ID, title, or stage..."),
          NativeSelect(h, {
            size: "sm",
            class: "w-44 text-xs",
            value: h.props.factory ?? "",
            onChange: ({ value }) => WorkflowsMsg.FilterFactory({ value }),
          }).children(
            NativeSelectOption(h).attr("value", "").children("All Factories"),
            factories.map((f) => NativeSelectOption(h).key(f.id).attr("value", f.id).children(f.name)),
          ),
          NativeSelect(h, {
            size: "sm",
            class: "w-40 text-xs",
            value: h.props.status ?? "",
            onChange: ({ value }) => WorkflowsMsg.FilterStatus({ value }),
          }).children(
            NativeSelectOption(h).attr("value", "").children("All Statuses"),
            RUN_STATUSES.map((st) =>
              NativeSelectOption(h).key(st).attr("value", st).children(st),
            ),
          ),
          Button(h, { variant: rootsOnly ? "default" : "outline", size: "xs" })
            .on("click", () => WorkflowsMsg.ToggleRootsOnly())
            .children(rootsOnly ? "Root Workflows Only" : "Show All (Incl. Sub-Workflows)"),
        ),
      ),

      QueryView(h, h.queries.runs, {
        emptyTitle: "No workflow runs match",
        emptyDescription: "Adjust filters or push new items into a queue.",
        onRetry: WorkflowsMsg.Refresh(),
        isEmpty: (p) => p.runs.length === 0,
        render: (page) => {
          const columns: ReadonlyArray<DataTableColumn<RunRow, typeof WorkflowsMsg.Type>> = [
            {
              id: "status",
              header: "Status",
              sortValue: (r) => r.status,
              render: (r) => StatusBadge(h, r.status),
            },
            {
              id: "run",
              header: "Workflow / Run ID",
              sortValue: (r) => r.title,
              render: (r) =>
                h.div.class("flex flex-col max-w-[240px]").children(
                  h.span.class("font-mono text-xs text-sky-400 truncate").children(r.id),
                  h.span.class("text-xs text-foreground truncate").children(r.title),
                ),
            },
            {
              id: "factory",
              header: "Factory & Arm",
              sortValue: (r) => r.factory_id,
              render: (r) =>
                h.div.class("flex flex-wrap items-center gap-1").children(
                  Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(r.factory_id),
                  r.arm_id && r.arm_id !== "default"
                    ? Badge(h, { variant: "secondary", class: "font-mono text-[10px] bg-violet-500/15 text-violet-300" }).children(
                        r.arm_id.slice(0, 14),
                      )
                    : null,
                  r.depth > 0
                    ? Badge(h, { variant: "secondary", class: "font-mono text-[10px] bg-sky-500/15 text-sky-300" }).children(
                        `d${r.depth}`,
                      )
                    : null,
                  (r.child_count ?? 0) > 0
                    ? Badge(h, { variant: "secondary", class: "font-mono text-[10px] bg-emerald-500/15 text-emerald-300" }).children(
                        `${r.child_count} sub`,
                      )
                    : null,
                ),
            },
            {
              id: "stage",
              header: "Stage",
              sortValue: (r) => r.current_stage,
              cellClass: "font-mono text-xs",
              render: (r) => r.current_stage,
            },
            {
              id: "started",
              header: "Started",
              sortValue: (r) => r.created_at,
              cellClass: "font-mono text-xs text-muted-foreground",
              render: (r) => fmtDateTime(r.created_at),
            },
            {
              id: "cost",
              header: "Duration / Cost",
              sortValue: (r) => r.cost_millicents,
              cellClass: "font-mono text-xs text-muted-foreground",
              render: (r) => {
                const durMs = Math.max(0, Date.parse(r.updated_at) - Date.parse(r.created_at));
                return `${fmtDuration(durMs)} · ${fmtUsd(r.cost_millicents)}`;
              },
            },
            {
              id: "actions",
              header: "Actions",
              align: "right",
              render: (r) =>
                Button(h, { variant: "outline", size: "xs" })
                  .on("click", () => WorkflowsMsg.OpenWorkflow({ runId: r.id }))
                  .children("Inspect"),
            },
          ];

          return DataTable(h, {
            rows: page.runs,
            rowKey: (r) => r.id,
            columns,
            onRowClick: (r) => WorkflowsMsg.OpenWorkflow({ runId: r.id }),
            sort: {
              sortKey: tableUrl.sortKey,
              sortDir: tableUrl.sortDir,
              onSort: (key, dir) => WorkflowsMsg.SortChanged({ key, dir }),
            },
            pagination: {
              mode: "cursor",
              shownCount: page.runs.length,
              totalCount: page.totalCount,
              hasPrev: model.cursorHistory.length > 0,
              hasNext: page.hasMore && Boolean(page.nextCursor),
              onPrev: WorkflowsMsg.PrevPage(),
              onNext: WorkflowsMsg.NextPage({ cursor: page.nextCursor ?? "" }),
            },
          });
        },
      }),
    );
  },
});
