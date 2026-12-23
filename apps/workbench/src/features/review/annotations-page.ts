import type { AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { counted } from "@factorify/application/control-plane/schemas";
import { type Annotation, AnnotationVerdictSchema } from "@factorify/sdk/protocol";
import { Value } from "@factorify/sdk/review";
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Contests } from "@wb/features/review/components/contests";
import { QueryView } from "@wb/components/shared/query-view";
import { ChoiceFilter, FactoryFilter, SearchFilter } from "@wb/components/shared/factory-filter";
import { PageHeader } from "@wb/components/shared/page-title";
import { factoryName } from "@wb/components/shared/run-columns";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { DayAndTime } from "@wb/components/shared/when";
import { Button } from "@wb/components/ui/button";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { NullableString } from "@wb/lib/field-schemas";
import { mergeUrlSearch, readTableUrlState, TableChange, turnPage } from "@wb/lib/table-url-state";
import { Icon } from "@wb/lib/icon";
import { SearchIcon, XIcon } from "@wb/lib/icons";
import { AnnotationsQuery, ContestsQuery } from "@wb/features/review/queries";
import { FactoriesQuery, refresh } from "@wb/lib/queries";
import { loadedOr } from "@wb/lib/results";
import { navigatePush, navigateReplace, navigateTable, openComparisonPage, reviewHref, WorkbenchRoute } from "@wb/lib/routes";
import { sentence } from "@wb/lib/utils";

const VERDICTS: Readonly<Record<Annotation["verdict"], string>> = {
  good: "approved",
  bad: "rejected",
  rewind: "sent back",
  note: "note",
  better: "better of two",
  worse: "worse of two",
  same: "no difference",
};

const Message = UiSchema.TaggedEnum({
  Filtered: { by: Schema.Literals(["factory", "run", "verdict", "tag"]), value: Schema.String },
  SearchChanged: { value: Schema.String },
  TableChanged: { change: TableChange },
  PageTurned: { next: NullableString },
  OpenedComparison: { comparisonId: Schema.String },
  Refreshed: {},
});
type Message = typeof Message.Type;

/** How many there are, and how often the judge says what people say. */
const summaryOf = ({ alignment, total }: AnswerOf<typeof cp.annotations.listAnnotations>): string => {
  const { agreementRate, totalPairs } = alignment;
  return `${counted(total, "annotation")}${totalPairs > 0 ? `. The judge agrees with ${Math.round(agreementRate * 100)}% of ${counted(totalPairs, "verdict")}` : ""}.`;
};

export const AnnotationsPage = Html.component({
  name: "AnnotationsPage",
  props: WorkbenchRoute.cases.Annotations.fields.search,
  model: Schema.Struct({ history: Schema.Array(Schema.String) }),
  message: Message,
  queries: {
    factories: { query: FactoriesQuery, args: () => ({}) },
    contests: { query: ContestsQuery, args: ({ props }) => ({ factoryId: props.factory }) },
    page: {
      query: AnnotationsQuery,
      debounce: "250 millis",
      args: ({ props }) => ({
        factoryId: props.factory,
        runId: props.run,
        verdict: AnnotationVerdictSchema.literals.find((verdict) => verdict === props.verdict),
        tag: props.tag,
        search: props.q?.trim() || undefined,
        cursor: props.cursor,
      }),
    },
  },
}).make({
  init: () => ({ history: [] }),
  head: () => [Head.title("Annotations · Factorify")],
  update: ($, message) => {
    /** The list with these filters changed, from its first page. */
    const filtered = (change: Parameters<typeof mergeUrlSearch>[1]) => WorkbenchRoute.Annotations({ search: mergeUrlSearch({ ...$.props, cursor: undefined }, change) });
    return Message.match(message, {
      Filtered: ({ by, value }) =>
        $.evolve({ history: [] }).run(navigatePush(filtered(by === "factory" ? { factory: value, run: null } : { [by]: value }))),
      SearchChanged: ({ value }) => $.evolve({ history: [] }).run(navigateReplace(filtered({ q: value }))),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Annotations({ search: mergeUrlSearch($.props, change.search) }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.history, $.props.cursor, next);
        return $.evolve({ history }).run(navigatePush(filtered({ cursor })));
      },
      OpenedComparison: ({ comparisonId }) => $.run(openComparisonPage(comparisonId)),
      Refreshed: () => $.run(refresh("annotate")),
    });
  },
  view: (h, model) => {
    const { factory, q, run, tag, verdict } = h.props;
    const factories = loadedOr(h.queries.factories, []);
    const quiet = (words: string) => h.span.class("text-xs text-muted-foreground").children(words);
    const filter = (by: "run" | "tag", label: string) =>
      Button(h, { variant: "secondary", size: "xs" })
        .key(by)
        .attr("aria-label", `Show every ${by}`)
        .on("click", Message.Filtered({ by, value: "" }))
        .children(label, Icon(h, XIcon));

    const columnsFor = (rows: ReadonlyArray<Annotation>): ReadonlyArray<DataTableColumn<Annotation, Message>> => {
      const fields = [...new Set(rows.flatMap(({ data }) => Object.keys(data)))];
      // Each review page has fields of its own, so they are columns only where all the rows are of one factory.
      const oneFactory = new Set(rows.map(({ factoryId }) => factoryId)).size === 1;
      const fieldColumns: ReadonlyArray<DataTableColumn<Annotation, Message>> = oneFactory
        ? fields.map((name) => ({
            id: `field:${name}`,
            header: name,
            sortValue: ({ data }) => (typeof data[name] === "number" ? data[name] : JSON.stringify(data[name] ?? "")),
            render: ({ data }) => Value(h, data[name] ?? null),
          }))
        : fields.length > 0
          ? [{ id: "fields", header: "Fields", long: true, render: ({ data }) => (Object.keys(data).length > 0 ? Value(h, data) : null) }]
          : [];
      return [
        {
          id: "run",
          header: "Run",
          sortValue: ({ runTitle }) => runTitle,
          render: ({ factoryId, runId, runTitle }) =>
            h.div.children(
              h.a.attr("href", reviewHref(runId)).class("rounded-sm text-[13px] font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring").children(runTitle),
              run === undefined &&
                Button(h, { variant: "ghost", size: "icon-xs", class: "-my-1 ml-0.5 align-middle text-muted-foreground" })
                  .attrs({ "aria-label": `Show only ${runTitle}`, title: `Show only ${runTitle}` })
                  .on("click", Message.Filtered({ by: "run", value: runId }))
                  .children(Icon(h, SearchIcon)),
              h.div.class("text-muted-foreground").children(factoryName(factories, factoryId)),
            ),
        },
        {
          id: "verdict",
          header: "Verdict",
          sortValue: (row) => row.verdict,
          render: ({ comparison, review, ...row }) =>
            h.div.class("space-y-0.5").children(
              StatusBadge(h, VERDICTS[row.verdict]),
              review !== null && h.div.children(quiet(`at ${review}`)),
              comparison !== null && Button(h, { variant: "ghost", size: "xs" }).on("click", Message.OpenedComparison({ comparisonId: comparison })).children("See both"),
            ),
        },
        {
          id: "note",
          header: "Note",
          long: true,
          render: ({ note, tags }) =>
            h.div.class("space-y-1").children(
              note !== null && h.p.class("whitespace-pre-wrap break-words").children(note),
              h.div.class("flex flex-wrap gap-1").children(
                tags.map((one) => Button(h, { variant: one === tag ? "default" : "outline", size: "xs" }).key(one).on("click", Message.Filtered({ by: "tag", value: one })).children(one)),
              ),
            ),
        },
        ...fieldColumns,
        { id: "reviewer", header: "By", sortValue: ({ reviewer }) => reviewer, render: ({ reviewer }) => reviewer },
        {
          id: "judge",
          header: "Judge",
          sortValue: ({ judgePassed }) => String(judgePassed),
          render: ({ judgePassed }) => (judgePassed === null ? null : judgePassed ? "passed" : "did not pass"),
        },
        { id: "when", header: "When", sortValue: ({ createdAt }) => createdAt, cellClass: "text-muted-foreground", render: ({ createdAt }) => DayAndTime(h, createdAt) },
      ];
    };

    return h.div.class("space-y-4").children(
      PageHeader(h, { title: "Annotations", text: "What people said about runs, of every factory. Each review page adds fields of its own.", onRefresh: Message.Refreshed() }),
      h.div.class("flex flex-wrap items-center gap-2").children(
        SearchFilter(h, "Search notes, tags, fields and runs...", q, ({ value }) => Message.SearchChanged({ value })),
        FactoryFilter(h, factories, factory, ({ value }) => Message.Filtered({ by: "factory", value })),
        ChoiceFilter(h, {
          label: "Verdict",
          all: "All verdicts",
          choices: AnnotationVerdictSchema.literals.map((value) => ({ value, label: sentence(VERDICTS[value]) })),
          value: verdict,
          onChange: ({ value }) => Message.Filtered({ by: "verdict", value }),
          class: "w-36",
        }),
        run !== undefined && filter("run", `Run ${run}`),
        tag !== undefined && filter("tag", `Tag ${tag}`),
      ),
      Contests(h, loadedOr(h.queries.contests, [])),
      QueryView(h, h.queries.page, {
        onRetry: Message.Refreshed(),
        emptyTitle: [factory, q, run, tag, verdict].some((value) => value !== undefined) ? "No annotation matches" : "Nobody has said anything yet",
        emptyDescription: "What you say on a run's review page is listed here.",
        isEmpty: ({ annotations }) => annotations.length === 0,
        render: (page) =>
          h.div.class("space-y-3").children(
            h.p.class("text-xs text-muted-foreground").children(summaryOf(page)),
            DataTable(h, {
              rows: page.annotations,
              rowKey: ({ id }) => id,
              noun: "annotation",
              columns: columnsFor(page.annotations),
              url: readTableUrlState(h.props, "when"),
              onChange: (change) => Message.TableChanged({ change }),
              cursor: { history: model.history, page: { ...page, totalCount: page.total }, onTurn: (next) => Message.PageTurned({ next }) },
            }),
          ),
      }),
    );
  },
});
