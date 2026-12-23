import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { chosenFactory } from "@wb/domain/factory-choice";
import { QueryView } from "@wb/components/shell/query-view";
import { FactoryFilter, factoryOptions } from "@wb/components/shared/factory-filter";
import { PageTitle, RefreshButton } from "@wb/components/shared/page-title";
import { runColumns } from "@wb/components/shared/run-columns";
import { Button } from "@wb/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@wb/components/ui/card";
import { Input } from "@wb/components/ui/input";
import { NativeSelect } from "@wb/components/ui/native-select";
import { DataTable } from "@wb/components/ui/data-table";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS, TableChange, turnPage } from "@wb/domain/table-url-state";
import { Textarea } from "@wb/components/ui/textarea";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { Icon } from "@wb/lib/icon";
import { BadgeCheckIcon, GitBranchIcon, UploadIcon } from "@wb/lib/icons";
import { answeredBy, FactoriesQuery, lastLoaded, PushCsvCommand, refresh, RunsListQuery } from "@wb/queries";
import { navigatePush, navigateReplace, navigateTable, openRun, reviewRun, WorkbenchRoute } from "@wb/routes";

const WAITING_FOR_A_PERSON = "human-approval";
const BUCKETS = [
  { id: WAITING_FOR_A_PERSON, label: "Human Approval" },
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
  PageTurned: { next: Schema.NullOr(Schema.String) },
  TableChanged: { change: TableChange },
  ToggleCsvPush: {},
  CsvDraftChanged: { value: Schema.String },
  CsvFactoryChanged: { value: Schema.String },
  SubmitCsv: {},
  OpenReview: { runId: Schema.String },
  OpenWorkflow: { runId: Schema.String },
  ActionSucceeded: { message: Schema.String },
  ActionFailed: { message: Schema.String },
});
const ends = answeredBy((message) => QueueMsg.ActionFailed({ message }));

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
    /** Empty until one is picked: the batch is for the factory that the list is filtered to. */
    csvFactoryId: Schema.String,
    pushing: Schema.Boolean,
  }),
  message: QueueMsg,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    runs: {
      query: RunsListQuery,
      args: ({ props }) => ({
        bucket: props.bucket ?? WAITING_FOR_A_PERSON,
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
    csvFactoryId: "",
    pushing: false,
  }),
  head: () => [Head.title("Queue | Factorify")],
  update: ($, message) => {
    /** The list with one filter changed, from its first page. */
    const filtered = (change: { readonly [filter: string]: string | undefined }) =>
      WorkbenchRoute.Queue({
        search: mergeUrlSearch({ ...$.props, bucket: $.props.bucket ?? WAITING_FOR_A_PERSON, page: undefined, cursor: undefined }, change),
      });
    return QueueMsg.match(message, {
      Refresh: () => $.run(refresh("queue")),
      SetBucket: ({ bucket }) => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ bucket }))),
      SetFactory: ({ factory }) => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ factory }))),
      SearchChanged: ({ value }) => $.evolve({ searchDraft: value, cursorHistory: [] }).run(navigateReplace(filtered({ q: value.trim() }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.cursorHistory, $.props.cursor, next);
        return $.evolve({ cursorHistory: history }).run(navigatePush(filtered({ cursor })));
      },
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Queue({ search: mergeUrlSearch($.props, change.search) }))),
      ToggleCsvPush: () => $.evolve({ showCsv: !$.model.showCsv }),
      CsvDraftChanged: ({ value }) => $.evolve({ csvDraft: value }),
      CsvFactoryChanged: ({ value }) => $.evolve({ csvFactoryId: value }),
      SubmitCsv: () => {
        const factory = chosenFactory($.model.csvFactoryId || $.props.factory, lastLoaded($.queries.factories) ?? []);
        if (!factory) return $;
        return $.evolve({ pushing: true }).run(
          PushCsvCommand.make({ queueId: "default", factoryId: factory.id, csvText: $.model.csvDraft }).pipe(
            ends(() => QueueMsg.ActionSucceeded({ message: "CSV batch pushed to default queue" })),
          ),
        );
      },
      OpenReview: ({ runId }) => $.run(reviewRun(runId)),
      OpenWorkflow: ({ runId }) => $.run(openRun(runId)),
      ActionSucceeded: ({ message: text }) =>
        $.send(ToastProvider, toast.success({ id: `q-${text}`, title: text })).evolve({
          pushing: false,
          showCsv: false,
        }),
      ActionFailed: ({ message: text }) =>
        $.send(ToastProvider, toast.error({ id: "q-err", title: "Queue action failed", description: text })).evolve({
          pushing: false,
        }),
    });
  },
  view: (h, model) => {
    const activeBucket = h.props.bucket ?? WAITING_FOR_A_PERSON;
    const factories = lastLoaded(h.queries.factories) ?? [];
    const csvFactory = chosenFactory(model.csvFactoryId || h.props.factory, factories);

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        PageTitle(h, { title: "Queue", text: "Runs by where they stand. Opens on those that wait for a person." }),
        h.div.class("flex items-center gap-2").children(
          Button(h, { variant: "outline", size: "xs" })
            .on("click", () => QueueMsg.ToggleCsvPush())
            .children(Icon(h, UploadIcon, { class: "size-3.5" }), "Bulk CSV Push"),
          RefreshButton(h, QueueMsg.Refresh()),
        ),
      ),

      model.showCsv
        ? Card(h, { size: "sm", class: "bg-zinc-950/90 border-sky-500/30" }).children(
            CardHeader(h).children(CardTitle(h, { class: "text-sm" }).children("Push CSV Batch to Default Queue")),
            CardContent(h, { class: "space-y-2.5" }).children(
              NativeSelect(h, {
                size: "sm",
                class: "w-56 text-xs",
                value: csvFactory?.id ?? "",
                onChange: ({ value }) => QueueMsg.CsvFactoryChanged({ value }),
              }).children(factoryOptions(h, factories)),
              Textarea(h, {
                class: "min-h-[96px] font-mono text-xs",
                props: { value: model.csvDraft },
                onUpdate: ({ value }) => QueueMsg.CsvDraftChanged({ value }),
              }),
              Button(h, { size: "sm", props: { disabled: model.pushing || !csvFactory } })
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
        FactoryFilter(h, factories, h.props.factory, ({ value }) => QueueMsg.SetFactory({ factory: value })),
      ),

      QueryView(h, h.queries.runs, {
        onRetry: QueueMsg.Refresh(),
        emptyTitle: "Queue bucket is empty",
        emptyDescription: "Switch buckets or push new runs into the factory.",
        isEmpty: (p) => p.runs.length === 0,
        render: (page) => {
          const { status, factory, step, rubric, updated } = runColumns<typeof QueueMsg.Type>(h);
          return DataTable(h, {
            rows: page.runs,
            rowKey: (r) => r.id,
            columns: [
              status,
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
              factory,
              step,
              rubric,
              updated,
              {
                id: "actions",
                header: "Actions",
                align: "right",
                render: (r) =>
                  h.div.class("inline-flex items-center gap-1.5").children(
                    Button(h, { variant: "default", size: "xs" })
                      .on("click", () => QueueMsg.OpenReview({ runId: r.id }))
                      .children(Icon(h, BadgeCheckIcon, { class: "size-3" }), "Review"),
                    Button(h, { variant: "outline", size: "xs" })
                      .on("click", () => QueueMsg.OpenWorkflow({ runId: r.id }))
                      .children(Icon(h, GitBranchIcon, { class: "size-3" }), "Workflow"),
                  ),
              },
            ],
            url: readTableUrlState(h.props, "updated"),
            onChange: (change) => QueueMsg.TableChanged({ change }),
            cursor: { history: model.cursorHistory, page, onTurn: (next) => QueueMsg.PageTurned({ next }) },
          });
        },
      }),
    );
  },
});
