import { Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { QueryView } from "@wb/components/shell/query-view";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Badge } from "@wb/components/ui/badge";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@wb/components/ui/native-select";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { currentStep } from "@wb/domain/run-status";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS } from "@wb/domain/table-url-state";
import type { RunRow } from "@wb/domain/types";
import { Textarea } from "@wb/components/ui/textarea";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { formatWorkbenchError } from "@wb/domain/errors";
import { fmtShortTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, RefreshCcwIcon, SparklesIcon, UploadIcon } from "@wb/lib/icons";
import { FactoriesQuery, PushCsvCommand, RefreshTagsCommand, RunsListQuery } from "@wb/queries";
import { navigatePush, navigateReplace, WorkbenchRoute } from "@wb/routes";

const BUCKETS: ReadonlyArray<{ readonly id: string; readonly label: string }> = [
  { id: "human-approval", label: "Human Approval" },
  { id: "in-flight", label: "In Flight" },
  { id: "queued", label: "Queued" },
  { id: "paused", label: "Paused / Failed" },
  { id: "passed", label: "Passed" },
  { id: "all", label: "All Runs" },
];

const QueueMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SetBucket: { bucket: Schema.String },
  SetFactory: { factory: Schema.String },
  SearchChanged: { value: Schema.String },
  NextPage: { cursor: Schema.String },
  PrevPage: {},
  SortChanged: { key: Schema.String, dir: Schema.Literals(["asc", "desc"]) },
  ToggleCsvPush: {},
  CsvDraftChanged: { value: Schema.String },
  CsvFactoryChanged: { value: Schema.String },
  SubmitCsv: {},
  OpenAnnotate: { runId: Schema.String },
  OpenWorkflow: { runId: Schema.String },
  ActionSucceeded: { message: Schema.String },
  ActionFailed: { message: Schema.String },
});

export const QueuePage = Html.component({
  name: "QueuePage",
  props: Schema.Struct({
    ...TABLE_URL_SEARCH_FIELDS,
    bucket: Schema.optional(Schema.String),
    factory: Schema.optional(Schema.String),
    stage: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    searchDraft: Schema.String,
    cursorHistory: Schema.Array(Schema.String),

    showCsv: Schema.Boolean,
    csvDraft: Schema.String,
    csvFactoryId: Schema.String,
    pushing: Schema.Boolean,
  }),
  message: QueueMsg,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    runs: {
      query: RunsListQuery,
      args: ({ props }) => ({
        bucket: props.bucket ?? "human-approval",
        ...(props.factory ? { factoryId: props.factory } : {}),
        ...(props.stage ? { stage: props.stage } : {}),
        ...(props.q ? { search: props.q } : {}),
        ...(props.cursor ? { cursor: props.cursor } : {}),
        limit: 30,
      }),
    },
  },
}).make({
  init: ($) => ({
    searchDraft: $.props.q ?? "",
    cursorHistory: [],

    showCsv: false,
    csvDraft: 'title,payload\nSample Run 1,{"topic":"intro"}',
    csvFactoryId: $.props.factory ?? "example-editorial",
    pushing: false,
  }),
  head: () => [Head.title("Queue | Factorify")],
  update: ($, message) =>
    QueueMsg.match(message, {
      Refresh: () => $.run(RefreshTagsCommand.make({ scope: "queue" }).pipe(Command.asNoop)),
      SetBucket: ({ bucket }) =>
        $.evolve({ cursorHistory: [] }).run(
          navigatePush(
            WorkbenchRoute.Queue({
              search: {
                bucket,
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
              },
            }),
          ),
        ),
      SetFactory: ({ factory }) =>
        $.evolve({ cursorHistory: [] }).run(
          navigatePush(
            WorkbenchRoute.Queue({
              search: {
                bucket: $.props.bucket ?? "human-approval",
                ...(factory ? { factory } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
              },
            }),
          ),
        ),
      SearchChanged: ({ value }) =>
        $.evolve({ searchDraft: value, cursorHistory: [] }).run(
          navigateReplace(
            WorkbenchRoute.Queue({
              search: {
                bucket: $.props.bucket ?? "human-approval",
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...(value.trim() ? { q: value.trim() } : {}),
              },
            }),
          ),
        ),
      NextPage: ({ cursor }) =>
        $.evolve({ cursorHistory: [...$.model.cursorHistory, $.props.cursor ?? ""] }).run(
          navigatePush(
            WorkbenchRoute.Queue({
              search: {
                bucket: $.props.bucket ?? "human-approval",
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                cursor,
              },
            }),
          ),
        ),
      PrevPage: () => {
        const prev = $.model.cursorHistory.at(-1) ?? "";
        return $.evolve({ cursorHistory: $.model.cursorHistory.slice(0, -1) }).run(
          navigatePush(
            WorkbenchRoute.Queue({
              search: {
                bucket: $.props.bucket ?? "human-approval",
                ...($.props.factory ? { factory: $.props.factory } : {}),
                ...($.props.q ? { q: $.props.q } : {}),
                ...(prev ? { cursor: prev } : {}),
              },
            }),
          ),
        );
      },
      ToggleCsvPush: () => $.evolve({ showCsv: !$.model.showCsv }),
      CsvDraftChanged: ({ value }) => $.evolve({ csvDraft: value }),
      CsvFactoryChanged: ({ value }) => $.evolve({ csvFactoryId: value }),
      SubmitCsv: () =>
        $.evolve({ pushing: true }).run(
          PushCsvCommand.make({
            queueId: "default",
            factoryId: $.model.csvFactoryId || "example-editorial",
            csvText: $.model.csvDraft,
          }).pipe(
            Command.match({
              onSuccess: () => QueueMsg.ActionSucceeded({ message: "CSV batch pushed to default queue" }),
              onFailure: (e) => QueueMsg.ActionFailed({ message: formatWorkbenchError(e) }),
            }),
          ),
        ),
      OpenAnnotate: ({ runId }) => $.run(navigatePush(WorkbenchRoute.AnnotateRun({ params: { runId }, search: {} }))),
      SortChanged: ({ key, dir }) =>
        $.run(
          navigateReplace(
            WorkbenchRoute.Queue({
              search: mergeUrlSearch($.props, { sort: key, dir }),
            }),
          ),
        ),
      OpenWorkflow: ({ runId }) => $.run(navigatePush(WorkbenchRoute.WorkflowDetail({ params: { runId }, search: {} }))),
      ActionSucceeded: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `q-${text}`, title: text })).evolve({
          pushing: false,
          showCsv: false,
        }),
      ActionFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "q-err", title: "Queue action failed", description: text })).evolve({
          pushing: false,
        }),
    }),
  view: (h, model) => {
    const tableUrl = readTableUrlState(h.props, { sortKey: "updated", sortDir: "desc" });
    const activeBucket = h.props.bucket ?? "human-approval";
    const factories = h.queries.factories._tag === "Success" ? h.queries.factories.value : [];

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.div.class("space-y-0.5").children(
          h.h1.class("text-xl font-semibold tracking-tight").children("Queue"),
          h.p.class("text-xs text-muted-foreground").children(
            "Runs by where they stand. Opens on those that wait for a person.",
          ),
        ),
        h.div.class("flex items-center gap-2").children(
          Button(h, { variant: "outline", size: "xs" })
            .on("click", () => QueueMsg.ToggleCsvPush())
            .children(Icon(h, UploadIcon, { class: "size-3.5" }), "Bulk CSV Push"),
          Button(h, { variant: "outline", size: "xs" })
            .on("click", () => QueueMsg.Refresh())
            .children(Icon(h, RefreshCcwIcon, { class: "size-3.5" }), "Refresh"),
        ),
      ),

      model.showCsv
        ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-sky-500/30" }).children(
            CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children("Push CSV Batch to Default Queue")),
            CardContent(h, { class: "space-y-2.5" }).children(
              NativeSelect(h, {
                size: "sm",
                class: "w-56 text-xs",
                value: model.csvFactoryId,
                onChange: ({ value }) => QueueMsg.CsvFactoryChanged({ value }),
              }).children(
                factories.map((f) => NativeSelectOption(h).key(f.id).attr("value", f.id).children(f.name)),
              ),
              Textarea(h, {
                class: "min-h-[96px] font-mono text-xs",
                props: { value: model.csvDraft },
                onUpdate: ({ value }) => QueueMsg.CsvDraftChanged({ value }),
              }),
              Button(h, { size: "sm" })
                .disabled(model.pushing)
                .on("click", () => QueueMsg.SubmitCsv())
                .children(model.pushing ? "Pushing..." : "Push Batch"),
            ),
          )
        : null,

      h.div.class("flex flex-wrap items-center gap-1.5").children(
        BUCKETS.map((b) =>
          Button(h, { variant: activeBucket === b.id ? "default" : "outline", size: "xs" })
            .key(b.id)
            .on("click", () => QueueMsg.SetBucket({ bucket: b.id }))
            .children(b.label),
        ),
      ),

      h.div.class("flex flex-wrap items-center gap-2").children(
        Input(h, {
          class: "h-8 flex-1 min-w-[180px] text-xs",
          props: { value: model.searchDraft },
          onUpdate: ({ value }) => QueueMsg.SearchChanged({ value }),
        }).attr("placeholder", "Filter by Run ID, title, or step..."),
        NativeSelect(h, {
          size: "sm",
          class: "w-44 text-xs",
          value: h.props.factory ?? "",
          onChange: ({ value }) => QueueMsg.SetFactory({ factory: value }),
        }).children(
          NativeSelectOption(h).attr("value", "").children("All Factories"),
          factories.map((f) => NativeSelectOption(h).key(f.id).attr("value", f.id).children(f.name)),
        ),
      ),

      QueryView(h, h.queries.runs, {
        emptyTitle: "Queue bucket is empty",
        emptyDescription: "Switch buckets or push new runs into the factory.",
        isEmpty: (p) => p.runs.length === 0,
        render: (page) => {
          const columns: ReadonlyArray<DataTableColumn<RunRow, typeof QueueMsg.Type>> = [
            {
              id: "status",
              header: "Status",
              sortValue: (r) => r.status,
              render: (r) => StatusBadge(h, r.status),
            },
            {
              id: "run",
              header: "Run",
              sortValue: (r) => r.title,
              render: (r) =>
                h.div.class("flex flex-col max-w-[240px]").children(
                  h.span.class("text-xs font-medium truncate").children(r.title),
                  h.span.class("font-mono text-[10px] text-muted-foreground truncate").children(r.id),
                ),
            },
            {
              id: "factory",
              header: "Factory",
              sortValue: (r) => r.factory_id,
              render: (r) => Badge(h, { variant: "outline", class: "font-mono text-[10px]" }).children(r.factory_id),
            },
            {
              id: "stage",
              header: "Step",
              sortValue: (r) => currentStep(r) ?? "",
              cellClass: "font-mono text-xs",
              render: (r) => currentStep(r) ?? "-",
            },
            {
              id: "rubric",
              header: "Rubric",
              sortValue: (r) => r.rubric_score ?? -1,
              cellClass: "font-mono text-xs",
              render: (r) => (r.rubric_score !== null ? `${r.rubric_score}/100` : "-"),
            },
            {
              id: "updated",
              header: "Updated",
              sortValue: (r) => r.updated_at,
              cellClass: "font-mono text-xs text-muted-foreground",
              render: (r) => fmtShortTime(r.updated_at),
            },
            {
              id: "actions",
              header: "Actions",
              align: "right",
              render: (r) =>
                h.div.class("inline-flex items-center gap-1.5").children(
                  Button(h, { variant: "default", size: "xs" })
                    .on("click", () => QueueMsg.OpenAnnotate({ runId: r.id }))
                    .children(Icon(h, SparklesIcon, { class: "size-3" }), "Annotate"),
                  Button(h, { variant: "outline", size: "xs" })
                    .on("click", () => QueueMsg.OpenWorkflow({ runId: r.id }))
                    .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Workflow"),
                ),
            },
          ];

          return DataTable(h, {
            rows: page.runs,
            rowKey: (r) => r.id,
            columns,
            sort: {
              sortKey: tableUrl.sortKey,
              sortDir: tableUrl.sortDir,
              onSort: (key, dir) => QueueMsg.SortChanged({ key, dir }),
            },
            pagination: {
              mode: "cursor",
              shownCount: page.runs.length,
              totalCount: page.totalCount,
              hasPrev: model.cursorHistory.length > 0,
              hasNext: page.hasMore && Boolean(page.nextCursor),
              onPrev: QueueMsg.PrevPage(),
              onNext: QueueMsg.NextPage({ cursor: page.nextCursor ?? "" }),
            },
          });
        },
      }),
    );
  },
});
