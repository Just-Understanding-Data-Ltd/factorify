import { Clock, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html";
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted, RUN_STATUSES } from "@factorify/application/control-plane/schemas";
import { ChoiceFilter, FactoryFilter, SearchFilter } from "@wb/components/shared/factory-filter";
import { PageTitle } from "@wb/components/shared/page-title";
import { QueryView } from "@wb/components/shared/query-view";
import { Button, ButtonLink } from "@wb/components/ui/button";
import { DataTable } from "@wb/components/ui/data-table";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@wb/components/ui/empty";
import { Switch } from "@wb/components/ui/switch";
import { BanditsQuery } from "@wb/features/bandits/queries";
import { inTheirPlaces } from "@wb/features/runs/held-rows";
import { RunsListQuery } from "@wb/features/runs/queries";
import { RowLink, workflowColumns } from "@wb/features/runs/run-rows";
import { StartRun, startable } from "@wb/features/runs/start-run";
import { fmtFromNow } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { GitBranchIcon, PlusIcon } from "@wb/lib/icons";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { lastLoaded, loadedOr } from "@wb/lib/results";
import { navigatePush, navigateReplace, navigateTable, openRun, reviewRun, WorkbenchRoute } from "@wb/lib/routes";
import { RUN_WAITING_FOR_HUMAN, statusWords } from "@wb/lib/run-status";
import { mergeUrlSearch, readTableUrlState, TableChange, turnPage } from "@wb/lib/table-url-state";
import type { RunsPageData } from "@wb/lib/types";
import { cn, sentence } from "@wb/lib/utils";

/** The statuses that are asked for most, one click away. The others are in a list beside them. */
const QUICK = [
  { status: "running", label: "Running" },
  { status: RUN_WAITING_FOR_HUMAN, label: "Waiting for you" },
  { status: "failed", label: "Failed" },
];
const isQuick = (status: string) => QUICK.some((quick) => quick.status === status);
const OTHERS = RUN_STATUSES.filter((status) => !isQuick(status)).map((status) => ({ value: status, label: sentence(statusWords(status)) }));

const StartButton = Html.ref("StartButton", "button");

/** For how long after the last thing they did there the reader is taken to be at work in the list. */
const STAYS_MS = 15_000;
/** From here on the page counts as scrolled down. */
const SCROLLED_PX = 24;

const WorkflowsMsg = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  Refresh: {},
  /** The reader did something in the list. */
  Worked: {},
  Left: {},
  Scrolled: { isScrolled: Schema.Boolean },
  /** Other filters, another order or another page. */
  MovedOn: {},
  ShowNew: { first: Schema.String },
  SteppedTo: { runId: Schema.String },
  FilterFactory: { value: Schema.String },
  FilterStatus: { value: Schema.String },
  SearchInput: { value: Schema.String },
  ToggleChildren: {},
  ClearFilters: {},
  TableChanged: { change: TableChange },
  PageTurned: { next: Schema.NullOr(Schema.String) },
  OpenWorkflow: { runId: Schema.String },
  ReviewRun: { runId: Schema.String },
  OpenedStart: {},
  ClosedStart: {},
});

export const WorkflowsPage = Html.component({
  name: "WorkflowsPage",
  props: WorkbenchRoute.cases.Workflows.fields.search,
  model: Schema.Struct({
    cursorHistory: Schema.Array(Schema.String),
    /** The time that ages are told by. Null until the clock has said it. */
    now: Schema.NullOr(Schema.Number),
    /** When the reader last did something in the list. Null once they have left it. */
    workedAt: Schema.NullOr(Schema.Number),
    isScrolled: Schema.Boolean,
    /** The rows that were there when the reader began to work in the list. They keep their places until the reader is done. */
    held: Schema.NullOr(cp.runTelemetry.listRuns.output.fields.runs),
    /** Whether the form that starts a run is open. */
    isStarting: Schema.Boolean,
  }),
  message: WorkflowsMsg,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    arms: { query: BanditsQuery, args: () => ({}) },
    runs: {
      query: RunsListQuery,
      debounce: "250 millis",
      args: ({ props }) => ({
        factoryId: props.factory,
        status: props.status,
        search: props.q?.trim() || undefined,
        cursor: props.cursor,
        rootsOnly: props.rootsOnly === "true",
        limit: 30,
      }),
    },
  },
}).make({
  init: () => ({ cursorHistory: [], now: null, workedAt: null, isScrolled: false, held: null, isStarting: false }),
  head: () => [Head.title("Workflows · Factorify")],
  onPropsChange: () => WorkflowsMsg.MovedOn(),
  subscriptions: ({ model }) => [
    Subscription.make(
      "workbench/WorkflowsClock",
      Stream.tick("5 seconds").pipe(Stream.mapEffect(() => Clock.currentTimeMillis), Stream.map((now) => WorkflowsMsg.Ticked({ now }))),
    ),
    HtmlSubscription.onWindow("scroll", ({ top }) => {
      const isScrolled = top > SCROLLED_PX;
      return isScrolled === model.isScrolled ? undefined : WorkflowsMsg.Scrolled({ isScrolled });
    }),
  ],
  update: ($, message) => {
    /** The list with one filter changed, from its first page. */
    const filtered = (change: { readonly [filter: string]: string | undefined }) =>
      WorkbenchRoute.Workflows({ search: mergeUrlSearch({ ...$.props, page: undefined, cursor: undefined }, change) });
    const { runs } = $.queries;
    /** The page after something happened on it. The rows are held while the reader is at work in the list, but none that are about to make way for others. */
    const after = (change: { readonly now?: number; readonly workedAt?: number | null; readonly isScrolled?: boolean }) => {
      const { isScrolled, now, workedAt } = { ...$.model, ...change };
      const isAtWork = isScrolled || (now !== null && workedAt !== null && now - workedAt < STAYS_MS);
      return $.evolve({ ...change, held: isAtWork ? ($.model.held ?? (runs.waiting ? null : (lastLoaded(runs)?.runs ?? null))) : null });
    };
    return WorkflowsMsg.match(message, {
      Ticked: ({ now }) => ($.model.now === null || runs.waiting ? after({ now }) : after({ now }).run(refresh("workflows"))),
      Refresh: () => $.run(refresh("workflows")),
      Worked: () => after({ workedAt: $.model.now }),
      Left: () => after({ workedAt: null }),
      Scrolled: ({ isScrolled }) => after({ isScrolled }),
      MovedOn: () => $.evolve({ held: null, workedAt: null }),
      ShowNew: ({ first }) => $.evolve({ held: null }).run(HtmlCommand.focus(RowLink.at(first), () => Component.noop)),
      SteppedTo: ({ runId }) => $.run(HtmlCommand.focus(RowLink.at(runId), () => Component.noop)),
      FilterFactory: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ factory: value }))),
      FilterStatus: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ status: value }))),
      SearchInput: ({ value }) => $.evolve({ cursorHistory: [] }).run(navigateReplace(filtered({ q: value }))),
      ToggleChildren: () =>
        $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ rootsOnly: $.props.rootsOnly === "true" ? undefined : "true" }))),
      ClearFilters: () => $.evolve({ cursorHistory: [] }).run(navigatePush(filtered({ factory: undefined, status: undefined, q: undefined, rootsOnly: undefined }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.cursorHistory, $.props.cursor, next);
        return $.evolve({ cursorHistory: history }).run(navigatePush(filtered({ cursor })));
      },
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Workflows({ search: mergeUrlSearch($.props, change.search) }))),
      OpenWorkflow: ({ runId }) => $.run(openRun(runId)),
      ReviewRun: ({ runId }) => $.run(reviewRun(runId)),
      OpenedStart: () => $.evolve({ isStarting: true }),
      ClosedStart: () => $.evolve({ isStarting: false }).run(HtmlCommand.focus(StartButton, () => Component.noop)),
    });
  },
  view: (h, model) => {
    const { cursor, factory, q, rootsOnly, status = "" } = h.props;
    const { runs } = h.queries;
    const factories = loadedOr(h.queries.factories, []);
    /** What was read last, also when it can't be read again: the list stays where it is meanwhile. */
    const read = AsyncResult.isFailure(runs) ? Option.getOrElse(runs.previousSuccess, () => runs) : runs;
    const counts = lastLoaded(runs)?.statusCounts;

    /** That the list follows what happens, or from when it is when it can't. */
    const liveness = () => {
      if (!AsyncResult.isSuccess(read)) return null;
      const readAt = AsyncResult.isFailure(runs) ? read.timestamp : undefined;
      return h.div
        .attr("role", "status")
        .class("flex flex-wrap items-center gap-2 text-xs text-muted-foreground")
        .children(
          h.span.attr("aria-hidden", "true").class(cn("size-1.5 rounded-full", readAt === undefined ? "bg-emerald-400" : "bg-amber-400")),
          readAt === undefined ? "Live" : `Not up to date, last read ${fmtFromNow(new Date(readAt).toISOString(), model.now ?? readAt)}`,
          readAt === undefined ? null : Button(h, { variant: "outline", size: "xs" }).on("click", () => WorkflowsMsg.Refresh()).children("Try again"),
        );
    };

    const canStart = startable(factories).length > 0;
    const startButton = () => Button(h, { size: "sm" }).on("click", () => WorkflowsMsg.OpenedStart()).children(Icon(h, PlusIcon), "Start a run");

    const quickly = (value: string, label: string, count: number | undefined) =>
      Button(h, { variant: status === value ? "secondary" : "ghost", class: cn("px-2 text-xs sm:px-2.5", status !== value && "text-muted-foreground") })
        .key(value)
        .attr("aria-pressed", `${status === value}`)
        .on("click", () => WorkflowsMsg.FilterStatus({ value }))
        .children(label, count === undefined ? null : h.span.class("tabular-nums text-muted-foreground").children(` ${count}`));

    const filters = h.div.class("flex flex-wrap items-center gap-2").children(
      SearchFilter(h, "Search by title, step or id", q, ({ value }) => WorkflowsMsg.SearchInput({ value })),
      FactoryFilter(h, factories, factory, ({ value }) => WorkflowsMsg.FilterFactory({ value })),
      // Where one line does not hold them all, the next begins here, whatever the counts are.
      h.div.class("hidden basis-full sm:max-[1400px]:block"),
      h.div
        .attrs({ role: "group", "aria-label": "Status" })
        .class("flex flex-wrap items-center gap-1 max-sm:order-1")
        .children(
          quickly("", "All", counts && Object.values(counts).reduce((sum, count) => sum + count, 0)),
          QUICK.map((quick) => quickly(quick.status, quick.label, counts && (counts[quick.status] ?? 0))),
        ),
      ChoiceFilter(h, {
        label: "Other statuses",
        all: "Other statuses",
        choices: OTHERS,
        value: isQuick(status) ? "" : status,
        onChange: ({ value }) => WorkflowsMsg.FilterStatus({ value }),
        class: "w-36",
      }),
      h.label.class("flex items-center gap-2 text-xs text-muted-foreground max-sm:order-2").children(
        Switch(h, { label: "Runs made by other runs", checked: rootsOnly !== "true", onToggle: () => WorkflowsMsg.ToggleChildren() }),
        "Runs made by other runs",
      ),
    );

    const nothing = () => {
      const isFiltered = Boolean(q?.trim() || factory || status || rootsOnly === "true");
      return Empty(h, { class: "border border-border/60 py-10" }).children(
        EmptyHeader(h).children(
          EmptyTitle(h).children(isFiltered ? "No run matches these filters" : "No runs yet"),
          isFiltered ? null : EmptyDescription(h).children("A schedule starts runs by itself, at the times you set."),
        ),
        isFiltered
          ? Button(h, { variant: "outline", size: "sm" }).on("click", () => WorkflowsMsg.ClearFilters()).children("Clear filters")
          : h.div.class("flex flex-wrap justify-center gap-2").children(
              canStart && startButton(),
              ButtonLink(h, { href: WorkbenchRoute.print(WorkbenchRoute.Schedules()), variant: "outline", size: "sm" }).children("Set up a schedule"),
            ),
      );
    };

    const list = (page: RunsPageData) => {
      const { held, now } = model;
      const { added, rows } = inTheirPlaces(held, page.runs);
      const [first] = page.runs;
      const before = new Map(held?.map((run) => [run.id, run]));
      const columns = workflowColumns<typeof WorkflowsMsg.Type>(h, {
        arms: loadedOr(h.queries.arms, null)?.arms ?? null,
        factories,
        now,
        runs: page.runs,
        onOpen: (runId) => WorkflowsMsg.OpenWorkflow({ runId }),
        onReview: (runId) => WorkflowsMsg.ReviewRun({ runId }),
      }).map((column) => {
        const { sortValue } = column;
        // Rows that are held are ordered by what they said when they were, so that no news moves one.
        return sortValue === undefined ? column : { ...column, sortValue: (run: (typeof rows)[number]) => sortValue(before.get(run.id) ?? run) };
      });
      /** A finger is only over the list while it presses it. */
      const isPointing = ({ pointerType }: Html.PointerPayload) => pointerType !== "touch";

      return h.section
        .attr("aria-label", "Runs")
        .on("pointermove", (pointer) => (isPointing(pointer) && (held === null || model.workedAt !== now) ? WorkflowsMsg.Worked() : undefined))
        .on("pointerleave", (pointer) => (isPointing(pointer) ? WorkflowsMsg.Left() : undefined))
        .on("focusin", () => WorkflowsMsg.Worked())
        .children(
          h.div
            .attr("aria-live", "polite")
            .class("pointer-events-none sticky top-15 z-20 flex h-0 justify-center sm:top-24 lg:top-11")
            .children(
              added > 0 && first
                ? Button(h, { size: "xs", class: "pointer-events-auto -translate-y-1/2 rounded-full shadow-lg" })
                    .on("click", () => WorkflowsMsg.ShowNew({ first: first.id }))
                    .children(`Show ${counted(added, "new run")}`)
                : null,
            ),
          DataTable(h, {
            rows,
            rowKey: (run) => run.id,
            noun: "run",
            columns,
            onRowClick: (run) => WorkflowsMsg.OpenWorkflow({ runId: run.id }),
            onStep: (run) => WorkflowsMsg.SteppedTo({ runId: run.id }),
            url: readTableUrlState(h.props, "started"),
            onChange: (change) => WorkflowsMsg.TableChanged({ change }),
            cursor: { history: model.cursorHistory, page, onTurn: (next) => WorkflowsMsg.PageTurned({ next }) },
          }),
        );
    };

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        PageTitle(h, { title: "Workflows", text: "Every run of every factory, the newest first. Open one to see its steps and what its agents said.", icon: GitBranchIcon }),
        h.div.class("flex flex-wrap items-center justify-between gap-3 max-sm:w-full").children(liveness(), canStart && startButton().ref(StartButton)),
      ),
      filters,
      QueryView(h, read, {
        errorTitle: "The runs can't be read",
        onRetry: WorkflowsMsg.Refresh(),
        render: (page) => (page.runs.length === 0 && model.held === null && !cursor ? nothing() : list(page)),
      }),
      model.isStarting && StartRun(h, { props: { factoryId: factory ?? lastLoaded(runs)?.runs[0]?.factory_id }, onEmit: { Closed: () => WorkflowsMsg.ClosedStart() } }),
    );
  },
});
