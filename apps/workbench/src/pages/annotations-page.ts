import { type Annotation, AnnotationVerdictSchema } from "@factorify/sdk/protocol";
import { Value } from "@factorify/sdk/review";
import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Contests } from "@wb/components/review/contests";
import { QueryView } from "@wb/components/shell/query-view";
import { FactoryFilter } from "@wb/components/shared/factory-filter";
import { PageTitle, RefreshButton } from "@wb/components/shared/page-title";
import { StatusBadge } from "@wb/components/shared/status-badge";
import { Button } from "@wb/components/ui/button";
import { DataTable, type DataTableColumn } from "@wb/components/ui/data-table";
import { Input } from "@wb/components/ui/input";
import { NativeSelect, NativeSelectOption, nativeSelectOptions } from "@wb/components/ui/native-select";
import { NullableString, optStr } from "@wb/domain/field-schemas";
import { mergeUrlSearch, readTableUrlState, TABLE_URL_SEARCH_FIELDS, TableChange, turnPage } from "@wb/domain/table-url-state";
import type { AnnotationsPageData } from "@wb/domain/types";
import { fmtDateTime } from "@wb/lib/format";
import { Icon } from "@wb/lib/icon";
import { SearchIcon, XIcon } from "@wb/lib/icons";
import { AnnotationsQuery, ContestsQuery, FactoriesQuery, loadedOr, refresh } from "@wb/queries";
import { navigatePush, navigateReplace, navigateTable, openComparisonPage, reviewRun, WorkbenchRoute } from "@wb/routes";

const VERDICTS: Readonly<Record<Annotation["verdict"], string>> = {
  good: "good",
  bad: "bad",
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
  OpenedRun: { runId: Schema.String },
  OpenedComparison: { comparisonId: Schema.String },
  Refreshed: {},
});
type Message = typeof Message.Type;

/** How many there are, and how often the judge says what people say. */
const summaryOf = ({ alignment, total }: AnnotationsPageData): string => {
  const { agreementRate = 0, totalPairs = 0 } = alignment;
  return `${total} ${total === 1 ? "annotation" : "annotations"}${totalPairs > 0 ? `. The judge agrees with ${Math.round(agreementRate * 100)}% of ${totalPairs} verdicts` : ""}.`;
};

export const AnnotationsPage = Html.component({
  name: "AnnotationsPage",
  props: Schema.Struct({ ...TABLE_URL_SEARCH_FIELDS, factory: optStr, run: optStr, verdict: optStr, tag: optStr }),
  model: Schema.Struct({ search: Schema.String, history: Schema.Array(Schema.String) }),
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
        search: props.q,
        cursor: props.cursor,
      }),
    },
  },
}).make({
  init: ($) => ({ search: $.props.q ?? "", history: [] }),
  head: () => [Head.title("Annotations · Factorify")],
  update: ($, message) => {
    /** The list with these filters changed, from its first page. */
    const filtered = (change: Parameters<typeof mergeUrlSearch>[1]) => WorkbenchRoute.Annotations({ search: mergeUrlSearch({ ...$.props, cursor: undefined }, change) });
    return Message.match(message, {
      Filtered: ({ by, value }) =>
        $.evolve({ history: [] }).run(navigatePush(filtered(by === "factory" ? { factory: value, run: null } : { [by]: value }))),
      SearchChanged: ({ value }) => $.evolve({ search: value, history: [] }).run(navigateReplace(filtered({ q: value.trim() }))),
      TableChanged: ({ change }) => $.run(navigateTable(change, WorkbenchRoute.Annotations({ search: mergeUrlSearch($.props, change.search) }))),
      PageTurned: ({ next }) => {
        const { history, cursor } = turnPage($.model.history, $.props.cursor, next);
        return $.evolve({ history }).run(navigatePush(filtered({ cursor })));
      },
      OpenedRun: ({ runId }) => $.run(reviewRun(runId)),
      OpenedComparison: ({ comparisonId }) => $.run(openComparisonPage(comparisonId)),
      Refreshed: () => $.run(refresh("annotate")),
    });
  },
  view: (h, model) => {
    const { factory, q, run, tag, verdict } = h.props;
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
            cellClass: "text-xs align-top",
            render: ({ data }) => Value(h, data[name] ?? null),
          }))
        : fields.length > 0
          ? [{ id: "fields", header: "Fields", cellClass: "text-xs align-top", render: ({ data }) => (Object.keys(data).length > 0 ? Value(h, data) : null) }]
          : [];
      return [
        { id: "when", header: "When", sortValue: ({ createdAt }) => createdAt, cellClass: "align-top font-mono text-xs text-muted-foreground", render: ({ createdAt }) => fmtDateTime(createdAt) },
        {
          id: "run",
          header: "Run",
          sortValue: ({ runTitle }) => runTitle,
          cellClass: "align-top",
          render: ({ factoryId, runId, runTitle }) =>
            h.div.class("max-w-[260px] space-y-0.5").children(
              h.div.class("flex items-center gap-1").children(
                h.button.attr("type", "button").class("truncate text-left text-xs font-medium text-sky-400 hover:underline").on("click", Message.OpenedRun({ runId })).children(runTitle),
                run === undefined &&
                  Button(h, { variant: "ghost", size: "icon-xs" }).attr("aria-label", `Show only ${runTitle}`).on("click", Message.Filtered({ by: "run", value: runId })).children(Icon(h, SearchIcon)),
              ),
              h.span.class("font-mono text-[10px] text-muted-foreground").children(factoryId),
            ),
        },
        {
          id: "verdict",
          header: "Verdict",
          sortValue: (row) => row.verdict,
          cellClass: "align-top",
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
          cellClass: "align-top",
          render: ({ note, tags }) =>
            h.div.class("max-w-[420px] space-y-1 text-xs").children(
              note !== null && h.p.class("whitespace-pre-wrap break-words").children(note),
              h.div.class("flex flex-wrap gap-1").children(
                tags.map((one) => Button(h, { variant: one === tag ? "default" : "outline", size: "xs" }).key(one).on("click", Message.Filtered({ by: "tag", value: one })).children(one)),
              ),
            ),
        },
        ...fieldColumns,
        { id: "reviewer", header: "By", sortValue: ({ reviewer }) => reviewer, cellClass: "align-top text-xs", render: ({ reviewer }) => reviewer },
        {
          id: "judge",
          header: "Judge",
          sortValue: ({ judgePassed }) => String(judgePassed),
          cellClass: "align-top text-xs",
          render: ({ judgePassed }) => (judgePassed === null ? quiet("-") : judgePassed ? "passed" : "did not pass"),
        },
      ];
    };

    return h.div.class("space-y-4").children(
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        PageTitle(h, { title: "Annotations", text: "What people said about runs, of every factory. Each review page adds fields of its own." }),
        RefreshButton(h, Message.Refreshed()),
      ),
      h.div.class("flex flex-wrap items-center gap-2").children(
        Input(h, { class: "h-8 min-w-[180px] flex-1 text-xs", props: { value: model.search }, onUpdate: ({ value }) => Message.SearchChanged({ value }) }).attrs({
          "aria-label": "Search annotations",
          placeholder: "Search notes, tags, fields and runs...",
        }),
        FactoryFilter(h, loadedOr(h.queries.factories, []), factory, ({ value }) => Message.Filtered({ by: "factory", value })),
        NativeSelect(h, { size: "sm", class: "w-36 text-xs", value: verdict ?? "", onChange: ({ value }) => Message.Filtered({ by: "verdict", value }) }).children(
          NativeSelectOption(h).attr("value", "").children("All verdicts"),
          nativeSelectOptions(h, AnnotationVerdictSchema.literals.map((value) => ({ value, label: VERDICTS[value] }))),
        ),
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
          h.div.class("space-y-2").children(
            quiet(summaryOf(page)),
            DataTable(h, {
              rows: page.annotations,
              rowKey: ({ id }) => id,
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
