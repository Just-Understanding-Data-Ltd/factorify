import { Schedule, Schema, Stream } from "effect";
import { RUN_STATUSES } from "@wb/domain/run-status";
import { Head, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { FactoryFilter } from "@wb/components/shared/factory-filter";
import { PageTitle, RefreshButton } from "@wb/components/shared/page-title";
import { runColumns } from "@wb/components/shared/run-columns";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS, TableChange, turnPage } from "@wb/domain/table-url-state";
import type { RunRow } from "@wb/domain/types";
import { fmtDateTime, fmtDuration, fmtUsd } from "@wb/lib/format";
import { GitBranchIcon } from "@wb/lib/icons";
import { FactoriesQuery, loadedOr, refresh, RunsListQuery } from "@wb/queries";
import { navigatePush, navigateReplace, navigateTable, openRun, WorkbenchRoute } from "@wb/routes";

const WorkflowsMsg = UiSchema.TaggedEnum({
  Refresh: {},
  FilterFactory: { value: Schema.String },
  FilterStatus: { value: Schema.String },
  SearchInput: { value: Schema.String },
  ToggleRootsOnly: {},
  ToggleAutoRefresh: {},
  TableChanged: { change: TableChange },
  PageTurned: { next: Schema.NullOr(Schema.String) },
  OpenWorkflow: { runId: Schema.String },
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
  update: ($, message) => {
    /** The list with one filter changed. The table's order and page are left out. */
    const filtered = (change: { readonly [filter: string]: string | undefined }) => {
      const { factory, status, q, rootsOnly } = $.props;
      return WorkbenchRoute.Workflows({ search: mergeUrlSearch({ factory, status, q, rootsOnly }, change) });
    };
    return WorkflowsMsg.match(message, {
      Refresh: () => $.run(refresh("workflows")),
      FilterFactory: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ factory: value }))),
      FilterStatus: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ status: value }))),
      SearchInput: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigateReplace(filtered({ q: value.trim() }))),
      ToggleRootsOnly: () =>
        $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ rootsOnly: $.props.rootsOnly === "true" ? undefined : "true" }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.cursorHistory, $.props.cursor, next);
        return $.evolve({ cursorHistory: history }).run(navigatePush(filtered({ cursor })));
      },
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Workflows({ search: mergeUrlSearch($.props, change.search) }))),
      ToggleAutoRefresh: () => $.evolve({ autoRefresh: !$.model.autoRefresh }),
      OpenWorkflow: ({ runId }) => $.run(openRun(runId)),
    });
  },
  view: (h, model) => {
    const factories = loadedOr(h.queries.factories, []);
    const rootsOnly = h.props.rootsOnly === "true";

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-3").children(
        PageTitle(h, {
          title: "Workflows",
          text: "Every run. Open one to see its steps, what it waits for, its events and what its agents said.",
          icon: GitBranchIcon,
        }),
        h.div.class("flex items-center gap-1.5").children(
          Button(h, { variant: model.autoRefresh ? "secondary" : "outline", size: "xs" })
            .on("click", () => WorkflowsMsg.ToggleAutoRefresh())
            .children(model.autoRefresh ? "Auto 5s: On" : "Auto 5s: Off"),
          RefreshButton(h, WorkflowsMsg.Refresh()),
        ),
      ),

      Card(h, { size: "sm", class: "bg-zinc-950/80" }).children(
        CardContent(h, { class: "flex flex-wrap items-center gap-2" }).children(
          Input(h, {
            class: "h-8 flex-1 min-w-[180px] text-xs",
            props: { value: h.props.q ?? "" },
            onUpdate: ({ value }) => WorkflowsMsg.SearchInput({ value }),
          }).attr("placeholder", "Search Run ID, title, or step..."),
          FactoryFilter(h, factories, h.props.factory, ({ value }) => WorkflowsMsg.FilterFactory({ value })),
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
            .children(rootsOnly ? "Without Child Runs" : "With Child Runs"),
        ),
      ),

      QueryView(h, h.queries.runs, {
        emptyTitle: "No workflow runs match",
        emptyDescription: "Adjust filters or push new items into a queue.",
        onRetry: WorkflowsMsg.Refresh(),
        isEmpty: (p) => p.runs.length === 0,
        render: (page) => {
          const { status, step } = runColumns<typeof WorkflowsMsg.Type>(h);
          const columns: ReadonlyArray<DataTableColumn<RunRow, typeof WorkflowsMsg.Type>> = [
            status,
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
            step,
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
            url: readTableUrlState(h.props, "started"),
            onChange: (change) => WorkflowsMsg.TableChanged({ change }),
            cursor: { history: model.cursorHistory, page, onTurn: (next) => WorkflowsMsg.PageTurned({ next }) },
          });
        },
      }),
    );
  },
});
