import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { counted, isTerminalRunStatus } from "@factorify/application/control-plane/schemas";
import { chosenFactory, factoryChoices } from "@wb/lib/factory-choice";
import { Busy } from "@wb/lib/field-schemas";
import { QueryView } from "@wb/components/shared/query-view";
import { FactoryFilter, SearchFilter } from "@wb/components/shared/factory-filter";
import { PageHeader } from "@wb/components/shared/page-title";
import { runColumns } from "@wb/components/shared/run-columns";
import { Button, ButtonLink } from "@wb/components/ui/button";
import { DataTable } from "@wb/components/ui/data-table";
import { FormDialog } from "@wb/components/ui/dialog";
import { LabelledField } from "@wb/components/ui/labelled-field";
import { NativeSelect, nativeSelectOptions } from "@wb/components/ui/native-select";
import { mergeUrlSearch, readTableUrlState, TableChange, turnPage } from "@wb/lib/table-url-state";
import { Textarea } from "@wb/components/ui/textarea";
import { ToastProvider, toast } from "@wb/components/ui/sonner";
import { Icon } from "@wb/lib/icon";
import { BadgeCheckIcon, UploadIcon } from "@wb/lib/icons";
import { cn } from "@wb/lib/utils";
import { PushCsvCommand } from "@wb/features/queues/queries";
import { RunsListQuery } from "@wb/features/runs/queries";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { answeredBy, lastLoaded } from "@wb/lib/results";
import { navigatePush, navigateReplace, navigateTable, reviewHref, WorkbenchRoute } from "@wb/lib/routes";
import { RUN_WAITING_FOR_HUMAN } from "@wb/lib/run-status";

const WAITING_FOR_A_PERSON = "human-approval";
/** The tabs, and what each says when no run is in it. */
const BUCKETS = [
  { id: WAITING_FOR_A_PERSON, label: "Waiting for you", empty: "Nothing waits for you" },
  { id: "in-flight", label: "Running", empty: "No run is running" },
  /** Also those that wait for a timer, a signal or a child run: a queue does not hold these. */
  { id: "queued", label: "Queued or waiting", empty: "No run is queued or waiting" },
  { id: "paused", label: "Paused or failed", empty: "No run is paused or failed" },
  { id: "passed", label: "Passed", empty: "No run has passed yet" },
  { id: "all", label: "All", empty: "No runs yet" },
];

/** Whether a CSV has a line under the names of its columns. */
const hasLines = (csv: string): boolean => csv.split(/\r?\n/).filter((line) => line.trim() !== "").length > 1;

/** What was typed under the lines that were `sent`, below the names of the columns. All of it once those were changed. */
const typedSince = (sent: string, csv: string): string => {
  const above = sent.trimEnd();
  const [names] = csv.split("\n", 1);
  return csv === sent ? "" : csv.startsWith(`${above}\n`) ? `${names}${csv.slice(above.length)}` : csv;
};

const QueueMsg = UiSchema.TaggedEnum({
  Refresh: {},
  SetBucket: { bucket: Schema.String },
  SetFactory: { factory: Schema.String },
  SearchChanged: { value: Schema.String },
  PageTurned: { next: Schema.NullOr(Schema.String) },
  TableChanged: { change: TableChange },
  OpenedCsv: {},
  ClosedCsv: {},
  CsvDraftChanged: { value: Schema.String },
  CsvFactoryChanged: { value: Schema.String },
  SubmitCsv: {},
  Pushed: { sent: Schema.String, started: Schema.Number, leftOut: Schema.Number },
  NotPushed: { why: Schema.String },
});
const ends = answeredBy((why) => QueueMsg.NotPushed({ why }));

export const QueuePage = Html.component({
  name: "QueuePage",
  props: WorkbenchRoute.cases.Queue.fields.search,
  model: Schema.Struct({
    cursorHistory: Schema.Array(Schema.String),
    showCsv: Schema.Boolean,
    csvDraft: Schema.String,
    /** Empty until one is picked: the batch is for the factory that the list is filtered to. */
    csvFactoryId: Schema.String,
    pushing: Busy,
    /** Why the last try started no run. */
    refusal: Schema.NullOr(Schema.String),
  }),
  message: QueueMsg,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    runs: {
      query: RunsListQuery,
      debounce: "250 millis",
      args: ({ props }) => ({
        bucket: props.bucket ?? WAITING_FOR_A_PERSON,
        factoryId: props.factory,
        stage: props.stage,
        search: props.q?.trim() || undefined,
        cursor: props.cursor,
        limit: 30,
      }),
    },
  },
}).make({
  init: () => ({
    cursorHistory: [],
    showCsv: false,
    csvDraft: "",
    csvFactoryId: "",
    pushing: false,
    refusal: null,
  }),
  head: () => [Head.title("Queue · Factorify")],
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
      SearchChanged: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigateReplace(filtered({ q: value }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.cursorHistory, $.props.cursor, next);
        return $.evolve({ cursorHistory: history }).run(navigatePush(filtered({ cursor })));
      },
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Queue({ search: mergeUrlSearch($.props, change.search) }))),
      OpenedCsv: () => $.evolve({ showCsv: true, refusal: null }),
      ClosedCsv: () => $.evolve({ showCsv: false }),
      CsvDraftChanged: ({ value }) => $.evolve({ csvDraft: value, refusal: null }),
      CsvFactoryChanged: ({ value }) => $.evolve({ csvFactoryId: value, refusal: null }),
      SubmitCsv: () => {
        const { csvDraft, csvFactoryId, pushing } = $.model;
        const factory = chosenFactory(csvFactoryId || $.props.factory, lastLoaded($.queries.factories) ?? []);
        if (!factory || pushing || !hasLines(csvDraft)) return $;
        return $.evolve({ pushing: true, refusal: null }).run(
          PushCsvCommand.make({ queueId: "default", factoryId: factory.id, csv: csvDraft }).pipe(
            ends(({ enqueued, skippedDuplicates }) => QueueMsg.Pushed({ sent: csvDraft, started: enqueued.length, leftOut: skippedDuplicates })),
          ),
        );
      },
      Pushed: ({ leftOut, sent, started }) => {
        if (started === 0) return $.evolve({ pushing: false, refusal: "A run with the title and input of each line is there already." });
        const left = typedSince(sent, $.model.csvDraft);
        const description = leftOut === 0 ? {} : { description: `${counted(leftOut, "line")} ${leftOut === 1 ? "was" : "were"} left out: a run with its title and input is there already.` };
        return $.send(ToastProvider, toast.success({ id: "queue-csv", title: `${counted(started, "run")} queued`, ...description })).evolve({ pushing: false, showCsv: hasLines(left), csvDraft: hasLines(left) ? left : "" });
      },
      NotPushed: ({ why }) => $.evolve({ pushing: false, refusal: why }),
    });
  },
  view: (h, model) => {
    const activeBucket = h.props.bucket ?? WAITING_FOR_A_PERSON;
    const factories = lastLoaded(h.queries.factories) ?? [];
    const bucket = BUCKETS.find(({ id }) => id === activeBucket);
    const isFiltered = Boolean(h.props.q?.trim() || h.props.factory || h.props.stage);

    const csvForm = () => {
      const { csvDraft, csvFactoryId, pushing, refusal } = model;
      const factory = chosenFactory(csvFactoryId || h.props.factory, factories);
      return FormDialog(
        h,
        {
          title: "Start runs from a CSV",
          text: "One run for each line. They start as soon as a worker is free.",
          onClose: QueueMsg.ClosedCsv(),
          onSubmit: QueueMsg.SubmitCsv(),
          send: pushing ? "Starting..." : "Start the runs",
          canSend: factory !== undefined && hasLines(csvDraft),
          busy: pushing,
          refusal,
        },
        h.div.class("space-y-5").children(
          LabelledField(
            h,
            { label: "Factory" },
            NativeSelect(h, { class: "w-full", value: factory?.id ?? "", onChange: ({ value }) => QueueMsg.CsvFactoryChanged({ value }) }).children(nativeSelectOptions(h, factoryChoices(factories))),
          ),
          LabelledField(
            h,
            {
              label: "Lines",
              hint: "The first line names the columns, which are what each run is given. The column title, topic or name is also what the run is called.",
            },
            Textarea(h, { class: "min-h-36 font-mono", props: { value: csvDraft }, onUpdate: ({ value }) => QueueMsg.CsvDraftChanged({ value }) }).attr("placeholder", "title,audience\nHow tides work,children\nWhy the sea is salty,adults"),
          ),
        ),
      );
    };

    return h.div.class("space-y-4").children(
      PageHeader(h, {
        title: "Queue",
        text: "Runs by where they stand. Opens on those that wait for a person.",
        onRefresh: QueueMsg.Refresh(),
        actions: [
          Button(h, { variant: "outline", size: "xs" })
            .on("click", () => QueueMsg.OpenedCsv())
            .children(Icon(h, UploadIcon, { class: "size-3.5" }), "Start runs from a CSV"),
        ],
      }),

      h.div.attrs({ role: "group", "aria-label": "Where they stand" }).class("flex flex-wrap items-center gap-1").children(
        BUCKETS.map(({ id, label }) =>
          Button(h, { variant: activeBucket === id ? "secondary" : "ghost", class: cn("px-2 text-xs sm:px-2.5", activeBucket !== id && "text-muted-foreground") })
            .key(id)
            .attr("aria-pressed", `${activeBucket === id}`)
            .on("click", () => QueueMsg.SetBucket({ bucket: id }))
            .children(label),
        ),
      ),

      h.div.class("flex flex-wrap items-center gap-2").children(
        SearchFilter(h, "Search by title, step or id", h.props.q, ({ value }) => QueueMsg.SearchChanged({ value })),
        FactoryFilter(h, factories, h.props.factory, ({ value }) => QueueMsg.SetFactory({ factory: value })),
      ),

      QueryView(h, h.queries.runs, {
        onRetry: QueueMsg.Refresh(),
        emptyTitle: isFiltered ? "No run matches these filters" : (bucket?.empty ?? "No runs here"),
        isEmpty: (p) => p.runs.length === 0,
        render: (page) => {
          const { title, standing, rubric, updated } = runColumns<typeof QueueMsg.Type>(h, factories);
          return DataTable(h, {
            rows: page.runs,
            rowKey: (r) => r.id,
            noun: "run",
            columns: [
              title,
              standing(),
              rubric,
              updated,
              {
                id: "actions",
                header: "What to do",
                headerHidden: true,
                align: "right",
                // One that is still being made has nothing to review.
                render: (r) =>
                  r.status === RUN_WAITING_FOR_HUMAN || isTerminalRunStatus(r.status)
                    ? ButtonLink(h, { href: reviewHref(r.id), variant: "outline", size: "xs" }).children(Icon(h, BadgeCheckIcon), "Review it")
                    : null,
              },
            ],
            url: readTableUrlState(h.props, "updated"),
            onChange: (change) => QueueMsg.TableChanged({ change }),
            cursor: { history: model.cursorHistory, page, onTurn: (next) => QueueMsg.PageTurned({ next }) },
          });
        },
      }),
      model.showCsv && csvForm(),
    );
  },
});
